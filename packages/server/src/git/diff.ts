import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  DIFF_FILE_MAX_BYTES,
  DIFF_GIT_TIMEOUT_MS,
  DIFF_MAX_FILES,
  DIFF_TOTAL_MAX_BYTES,
  DIFF_UNTRACKED_MAX_BYTES,
  DiffFailed,
  type DiffFile,
  type DiffResult,
  type DiffSummary,
  type DiffTotals,
} from "@aftermath/contracts";
import { Deferred, Effect } from "effect";

/*
 * The working tree diffed against a base, measured through a TEMPORARY index so the owner's
 * `.git/index` is never locked or changed, and a TEMPORARY object dir (the owner's objects as
 * its alternate) so nothing lands in `.git/objects`: intent-to-add entries store no content
 * blob, and the one empty blob git records for them goes to the temp dir. Every git call is an async `execFile`
 * (no shell) with a timeout and a byte cap; parsers yield to the event loop every
 * PARSE_YIELD_EVERY entries. Logs carry a reason tag only, never a path or patch text.
 */

/** Stats and listings: at most this many bytes per git call. */
const LIST_MAX_BYTES = DIFF_MAX_FILES * 4096;
/** A patch one byte past the cap is enough to know it is too large. */
const PATCH_MAX_BYTES = DIFF_FILE_MAX_BYTES + 1;
const PARSE_YIELD_EVERY = 200;
const LSTAT_CONCURRENCY = 16;
const PATCH_CONCURRENCY = 4;
/** Paths per `git add --intent-to-add` call: well under any argv limit. */
const ADD_BATCH = 100;
const TEMP_PREFIX = "aftermath-diff-";
const MODE_SYMLINK = "120000";
const MODE_SUBMODULE = "160000";
const NUL = 0;

/** Inherited variables that would point git somewhere other than the workdir's own repo. */
const STRIPPED_GIT_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_EXTERNAL_DIFF",
] as const;
const APP_ENV_PREFIX = "AFTERMATH_";

/**
 * Global flags on every call. The brief's four, plus three that keep a read-only diff from
 * starting a filesystem-monitor daemon, running auto-gc or writing a shared index into `.git`.
 */
const GLOBAL_FLAGS = [
  "-c",
  "core.quotepath=off",
  "-c",
  "diff.renames=true",
  "-c",
  "diff.noprefix=false",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "gc.auto=0",
  "-c",
  "core.splitIndex=false",
] as const;
/** `--relative`: paths are reported relative to the workdir and never outside it. */
const DIFF_FLAGS = ["--no-ext-diff", "--no-textconv", "--no-color", "--relative", "-M"] as const;

export type DiffBaseSpec = { readonly kind: "head" };
export type DiffMode = "summary" | "full";

type GitFailure = "exit" | "timeout" | "overflow" | "missing";

/** Internal: why one git call did not succeed. Mapped to `DiffFailed` at the top. */
class GitRunError {
  readonly _tag = "GitRunError";
  readonly failure: GitFailure;
  constructor(failure: GitFailure) {
    this.failure = failure;
  }
}

/** The temporary index and object dir one run works in. */
type TempRepo = {
  readonly indexFile: string;
  readonly objectDir: string;
  readonly ownerObjectDir: string;
};

/** The alternates list is `:`-separated; a path holding `:` or starting with `"` is C-quoted. */
const quoteAlternate = (path: string): string =>
  path.includes(":") || path.startsWith('"')
    ? `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : path;

const gitEnv = (temp: TempRepo | null): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(APP_ENV_PREFIX)) continue;
    if ((STRIPPED_GIT_ENV as readonly string[]).includes(key)) continue;
    env[key] = value;
  }
  if (temp !== null) {
    env.GIT_INDEX_FILE = temp.indexFile;
    // Anything git writes (the empty blob an intent-to-add entry records) lands in the temp
    // object dir; the owner's objects are read through the alternate and never written.
    env.GIT_OBJECT_DIRECTORY = temp.objectDir;
    env.GIT_ALTERNATE_OBJECT_DIRECTORIES = quoteAlternate(temp.ownerObjectDir);
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.LC_ALL = "C";
  return env;
};

type ErrnoLike = { code?: unknown; killed?: boolean; signal?: unknown };

/** One git call: stdout as bytes. Interrupting the fiber kills the child. */
const runGit = (
  workdir: string,
  args: readonly string[],
  opts: { readonly temp: TempRepo | null; readonly maxBuffer: number; readonly input?: string },
): Effect.Effect<Buffer, GitRunError> =>
  Effect.callback<Buffer, GitRunError>((resume, signal) => {
    const child = execFile(
      "git",
      ["-C", workdir, ...GLOBAL_FLAGS, ...args],
      {
        cwd: workdir,
        env: gitEnv(opts.temp),
        timeout: DIFF_GIT_TIMEOUT_MS,
        maxBuffer: opts.maxBuffer,
        windowsHide: true,
        encoding: "buffer",
        signal,
      },
      (error, stdout) => {
        if (error === null) return resume(Effect.succeed(stdout));
        const e = error as ErrnoLike;
        const failure: GitFailure =
          e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            ? "overflow"
            : e.code === "ENOENT"
              ? "missing"
              : e.killed === true && e.signal !== null
                ? "timeout"
                : "exit";
        resume(Effect.fail(new GitRunError(failure)));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input ?? "");
  });

const toDiffFailed = (e: GitRunError): DiffFailed =>
  new DiffFailed({
    reason:
      e.failure === "timeout"
        ? "timeout"
        : e.failure === "overflow"
          ? "output-too-large"
          : e.failure === "missing"
            ? "git-missing"
            : "git-error",
  });

/** NUL-separated records as strings, yielding every PARSE_YIELD_EVERY records. */
const splitNul = (buf: Buffer): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const out: string[] = [];
    let start = 0;
    while (start < buf.length) {
      let end = buf.indexOf(NUL, start);
      if (end === -1) end = buf.length;
      out.push(buf.toString("utf8", start, end));
      start = end + 1;
      if (out.length % PARSE_YIELD_EVERY === 0) yield* Effect.yieldNow;
    }
    return out;
  });

/** Never a path outside the workdir: git reports none, this refuses one anyway. */
const isSafeRelative = (p: string): boolean =>
  p !== "" && !isAbsolute(p) && !p.split("/").includes("..");

type Stat = { additions: number | null; deletions: number | null; binary: boolean };

const parseNumstat = (tokens: readonly string[]): Effect.Effect<Map<string, Stat>> =>
  Effect.gen(function* () {
    const stats = new Map<string, Stat>();
    let i = 0;
    let n = 0;
    while (i < tokens.length) {
      const token = tokens[i++]!;
      const t1 = token.indexOf("\t");
      const t2 = t1 === -1 ? -1 : token.indexOf("\t", t1 + 1);
      if (t2 === -1) continue;
      const add = token.slice(0, t1);
      const del = token.slice(t1 + 1, t2);
      let path = token.slice(t2 + 1);
      if (path === "") {
        // The -z rename form: "a\td\t" NUL old NUL new.
        i++; // old path
        path = tokens[i++] ?? "";
      }
      const binary = add === "-" && del === "-";
      const prev = stats.get(path);
      const additions = binary ? null : Number(add);
      const deletions = binary ? null : Number(del);
      if (prev === undefined) {
        stats.set(path, { additions, deletions, binary });
      } else {
        // A type change can be reported as two records on one path.
        stats.set(path, {
          additions: prev.additions === null || additions === null ? null : prev.additions + additions,
          deletions: prev.deletions === null || deletions === null ? null : prev.deletions + deletions,
          binary: prev.binary || binary,
        });
      }
      if (++n % PARSE_YIELD_EVERY === 0) yield* Effect.yieldNow;
    }
    return stats;
  });

type RawEntry = {
  path: string;
  oldPath?: string;
  status: DiffFile["status"];
  mode: string;
};

const STATUS_BY_LETTER: Record<string, DiffFile["status"]> = {
  A: "added",
  C: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  T: "type-changed",
  U: "unmerged",
};

const parseRaw = (tokens: readonly string[]): Effect.Effect<RawEntry[]> =>
  Effect.gen(function* () {
    const entries: RawEntry[] = [];
    let i = 0;
    while (i < tokens.length) {
      const header = tokens[i++]!;
      if (!header.startsWith(":")) continue;
      const [oldMode = "", newMode = "", , , statusField = ""] = header.slice(1).split(" ");
      const letter = statusField.charAt(0);
      const status = STATUS_BY_LETTER[letter] ?? "modified";
      if (letter === "R" || letter === "C") {
        const oldPath = tokens[i++] ?? "";
        const path = tokens[i++] ?? "";
        entries.push(
          letter === "R"
            ? { path, oldPath, status, mode: newMode }
            : { path, status, mode: newMode },
        );
      } else {
        const path = tokens[i++] ?? "";
        entries.push({ path, status, mode: letter === "D" ? oldMode : newMode });
      }
      if (entries.length % PARSE_YIELD_EVERY === 0) yield* Effect.yieldNow;
    }
    return entries;
  });

const kindFor = (mode: string, stat: Stat | undefined): DiffFile["kind"] =>
  mode === MODE_SYMLINK
    ? "symlink"
    : mode === MODE_SUBMODULE
      ? "submodule"
      : stat?.binary === true
        ? "binary"
        : "text";

/** Today only HEAD. Phase 6: `{ kind: "branch-point", branch }` → `git merge-base HEAD <branch>`. */
const resolveBaseSha = (workdir: string, _base: DiffBaseSpec) =>
  runGit(workdir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
    temp: null,
    maxBuffer: 4096,
  }).pipe(
    Effect.map((out): string | null => out.toString("utf8").trim() || null),
    // An unborn branch exits non-zero: no base commit.
    Effect.catchIf(
      (e: GitRunError) => e.failure === "exit",
      () => Effect.succeed(null),
    ),
  );

type UntrackedPlan = {
  /** Added to the temp index with intent-to-add, so they diff (and rename) like tracked files. */
  toAdd: string[];
  /** Listed without a diff: nested repositories and files over the untracked cap. */
  extra: DiffFile[];
  /** Untracked paths past DIFF_MAX_FILES: counted, never listed. */
  omitted: number;
};

const planUntracked = (workdir: string, paths: readonly string[]) =>
  Effect.gen(function* () {
    const extra: DiffFile[] = [];
    const files: string[] = [];
    for (const raw of paths) {
      if (raw.endsWith("/")) {
        // A nested repository: listed, never recursed into or added.
        const path = raw.slice(0, -1);
        if (isSafeRelative(path)) {
          extra.push({
            path,
            status: "added",
            kind: "nested-repo",
            additions: null,
            deletions: null,
            patch: null,
          });
        }
      } else if (isSafeRelative(raw)) {
        files.push(raw);
      }
    }
    files.sort();
    const kept = files.slice(0, DIFF_MAX_FILES);
    const omitted = files.length - kept.length;
    const classified = yield* Effect.forEach(
      kept,
      (path) =>
        Effect.promise(() =>
          lstat(join(workdir, path)).then(
            (s): "add" | "too-large" | "skip" =>
              s.isSymbolicLink()
                ? "add"
                : s.isFile()
                  ? s.size > DIFF_UNTRACKED_MAX_BYTES
                    ? "too-large"
                    : "add"
                  : "skip",
            () => "skip" as const, // vanished since the listing
          ),
        ),
      { concurrency: LSTAT_CONCURRENCY },
    );
    const toAdd: string[] = [];
    kept.forEach((path, idx) => {
      const c = classified[idx];
      if (c === "add") toAdd.push(path);
      else if (c === "too-large") {
        extra.push({
          path,
          status: "added",
          kind: "too-large",
          additions: null,
          deletions: null,
          patch: null,
        });
      }
    });
    return { toAdd, extra, omitted } satisfies UntrackedPlan;
  });

/** Intent-to-add in batches; a batch that fails (a file vanished) is retried path by path. */
const addIntentToAdd = (workdir: string, temp: TempRepo, paths: readonly string[]) =>
  Effect.gen(function* () {
    const opts = { temp, maxBuffer: LIST_MAX_BYTES };
    for (let i = 0; i < paths.length; i += ADD_BATCH) {
      const batch = paths.slice(i, i + ADD_BATCH);
      const ok = yield* runGit(workdir, ["add", "--intent-to-add", "--", ...batch], opts).pipe(
        Effect.as(true),
        Effect.catchIf(
          (e: GitRunError) => e.failure === "exit",
          () => Effect.succeed(false),
        ),
      );
      if (ok) continue;
      for (const path of batch) {
        yield* runGit(workdir, ["add", "--intent-to-add", "--", path], opts).pipe(
          Effect.catchIf(
            (e: GitRunError) => e.failure === "exit",
            () => Effect.succeed(Buffer.alloc(0)),
          ),
        );
      }
    }
  });

/** Paths the owner's index holds as conflicted. Read-only: no GIT_INDEX_FILE override, optional locks off. */
const unmergedPaths = (workdir: string) =>
  runGit(workdir, ["ls-files", "-u", "-z"], { temp: null, maxBuffer: LIST_MAX_BYTES }).pipe(
    Effect.flatMap(splitNul),
    Effect.map((records) => {
      const set = new Set<string>();
      for (const r of records) {
        const tab = r.indexOf("\t");
        if (tab !== -1) set.add(r.slice(tab + 1));
      }
      return set;
    }),
  );

type Collected = { entries: DiffFile[]; omittedUntracked: number };

/** Every changed file, sorted by path, with counts and no patch. Runs inside the temp index. */
const collect = (workdir: string, temp: TempRepo, baseTree: string) =>
  Effect.gen(function* () {
    const listOpts = { temp, maxBuffer: LIST_MAX_BYTES };
    yield* runGit(workdir, ["read-tree", baseTree], listOpts);
    const untrackedOut = yield* runGit(
      workdir,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      listOpts,
    );
    const plan = yield* planUntracked(workdir, yield* splitNul(untrackedOut));
    yield* addIntentToAdd(workdir, temp, plan.toAdd);

    const numstatOut = yield* runGit(
      workdir,
      ["diff", ...DIFF_FLAGS, "--numstat", "-z", baseTree],
      listOpts,
    );
    const rawOut = yield* runGit(workdir, ["diff", ...DIFF_FLAGS, "--raw", "-z", baseTree], listOpts);
    const stats = yield* parseNumstat(yield* splitNul(numstatOut));
    const raw = yield* parseRaw(yield* splitNul(rawOut));
    const unmerged = yield* unmergedPaths(workdir);

    const entries: DiffFile[] = [];
    for (const r of raw) {
      if (!isSafeRelative(r.path)) continue;
      const s = stats.get(r.path);
      const base = {
        path: r.path,
        status: unmerged.has(r.path) ? ("unmerged" as const) : r.status,
        kind: kindFor(r.mode, s),
        additions: s?.additions ?? null,
        deletions: s?.deletions ?? null,
        patch: null,
      };
      entries.push(
        r.oldPath !== undefined && isSafeRelative(r.oldPath) ? { ...base, oldPath: r.oldPath } : base,
      );
    }
    entries.push(...plan.extra);
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { entries, omittedUntracked: plan.omitted } satisfies Collected;
  });

const totalsOf = ({ entries, omittedUntracked }: Collected): DiffTotals => {
  let additions = 0;
  let deletions = 0;
  let approximate = omittedUntracked > 0;
  for (const f of entries) {
    if (f.additions === null || f.deletions === null) approximate = true;
    additions += f.additions ?? 0;
    deletions += f.deletions ?? 0;
  }
  return { files: entries.length + omittedUntracked, additions, deletions, approximate };
};

const PATCHABLE = new Set<DiffFile["kind"]>(["text", "symlink", "submodule"]);

type PatchOutcome = { patch: Buffer } | { tooLarge: true };

const patchOf = (workdir: string, temp: TempRepo, baseTree: string, f: DiffFile) =>
  runGit(
    workdir,
    [
      "diff",
      ...DIFF_FLAGS,
      baseTree,
      "--",
      ...(f.oldPath !== undefined ? [f.oldPath] : []),
      f.path,
    ],
    { temp, maxBuffer: PATCH_MAX_BYTES },
  ).pipe(
    Effect.map((patch): PatchOutcome =>
      patch.length > DIFF_FILE_MAX_BYTES ? { tooLarge: true } : { patch },
    ),
    Effect.catchIf(
      (e: GitRunError) => e.failure === "overflow",
      () => Effect.succeed<PatchOutcome>({ tooLarge: true }),
    ),
  );

/**
 * Patches in path order, PATCH_CONCURRENCY at a time. Each file is its own call, so a
 * filename can never fake a header that splits one patch into two. Once the running total
 * would pass DIFF_TOTAL_MAX_BYTES, that file and every later one is `total-cap`.
 */
const withPatches = (workdir: string, temp: TempRepo, baseTree: string, listed: DiffFile[]) =>
  Effect.gen(function* () {
    const out: DiffFile[] = [];
    let total = 0;
    let capped = false;
    for (let i = 0; i < listed.length; i += PATCH_CONCURRENCY) {
      const chunk = listed.slice(i, i + PATCH_CONCURRENCY);
      const outcomes = capped
        ? chunk.map(() => null)
        : yield* Effect.forEach(
            chunk,
            (f) =>
              PATCHABLE.has(f.kind)
                ? patchOf(workdir, temp, baseTree, f)
                : Effect.succeed(null),
            { concurrency: PATCH_CONCURRENCY },
          );
      chunk.forEach((f, idx) => {
        if (!PATCHABLE.has(f.kind)) {
          out.push(f);
          return;
        }
        const o = outcomes[idx] ?? null;
        if (capped || o === null) {
          capped = true;
          out.push({ ...f, patch: null, omitted: "total-cap" });
        } else if ("tooLarge" in o) {
          out.push({ ...f, patch: null, omitted: "file-too-large" });
        } else if (total + o.patch.length > DIFF_TOTAL_MAX_BYTES) {
          capped = true;
          out.push({ ...f, patch: null, omitted: "total-cap" });
        } else {
          total += o.patch.length;
          out.push({ ...f, patch: o.patch.toString("utf8") });
        }
      });
    }
    return out;
  });

const isDirectory = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );

const run = (
  workdir: string,
  base: DiffBaseSpec,
  mode: DiffMode,
): Effect.Effect<DiffSummary | DiffResult, DiffFailed> =>
  Effect.gen(function* () {
    if (!(yield* isDirectory(workdir))) return { state: "missing" as const };
    const top = yield* runGit(workdir, ["rev-parse", "--show-toplevel"], {
      temp: null,
      maxBuffer: 4096,
    }).pipe(
      Effect.as(true),
      Effect.catchIf(
        (e: GitRunError) => e.failure === "exit",
        () => Effect.succeed(false),
      ),
    );
    if (!top) return { state: "no-git" as const };

    const sha = yield* resolveBaseSha(workdir, base);
    // The empty tree of this repo's hash algorithm; `hash-object` without -w writes nothing.
    const baseTree =
      sha ??
      (yield* runGit(workdir, ["hash-object", "-t", "tree", "--stdin"], {
        temp: null,
        maxBuffer: 4096,
        input: "",
      })).toString("utf8").trim();
    const diffBase = { kind: "head" as const, sha };
    const ownerObjectDir = (yield* runGit(
      workdir,
      ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
      { temp: null, maxBuffer: 4096 },
    ))
      .toString("utf8")
      .trim();

    const tempDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), TEMP_PREFIX)));
    const temp: TempRepo = {
      indexFile: join(tempDir, "index"),
      objectDir: join(tempDir, "objects"),
      ownerObjectDir,
    };
    return yield* Effect.gen(function* () {
      yield* Effect.promise(() => mkdir(temp.objectDir));
      const collected = yield* collect(workdir, temp, baseTree);
      const totals = totalsOf(collected);
      if (mode === "summary") {
        return {
          state: "ok" as const,
          base: diffBase,
          totals,
          computedAt: new Date().toISOString(),
        };
      }
      const listed = collected.entries.slice(0, DIFF_MAX_FILES);
      const files = yield* withPatches(workdir, temp, baseTree, listed);
      return {
        state: "ok" as const,
        base: diffBase,
        totals,
        files,
        omittedFiles: collected.entries.length - listed.length + collected.omittedUntracked,
      };
    }).pipe(
      Effect.ensuring(
        Effect.promise(() => rm(tempDir, { recursive: true, force: true }).catch(() => {})),
      ),
    );
  }).pipe(
    Effect.mapError(toDiffFailed),
    Effect.tapError((e) =>
      Effect.sync(() => console.error(`[server] diff failed: ${e.reason}`)),
    ),
  );

/** One run per (workdir, base, mode) at a time: concurrent callers share it. */
const inflight = new Map<string, Deferred.Deferred<DiffSummary | DiffResult, DiffFailed>>();

const singleFlight = (
  key: string,
  effect: Effect.Effect<DiffSummary | DiffResult, DiffFailed>,
): Effect.Effect<DiffSummary | DiffResult, DiffFailed> =>
  Effect.suspend(() => {
    const existing = inflight.get(key);
    if (existing !== undefined) return Deferred.await(existing);
    const deferred = Deferred.makeUnsafe<DiffSummary | DiffResult, DiffFailed>();
    inflight.set(key, deferred);
    // Detached: a caller that goes away does not cancel the run the others are waiting on.
    return Effect.forkDetach(
      effect.pipe(
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(deferred, exit)),
        Effect.ensuring(Effect.sync(() => inflight.delete(key))),
      ),
    ).pipe(Effect.andThen(Deferred.await(deferred)));
  });

export function workingTreeDiff(
  workdir: string,
  base: DiffBaseSpec,
  mode: "summary",
): Effect.Effect<DiffSummary, DiffFailed>;
export function workingTreeDiff(
  workdir: string,
  base: DiffBaseSpec,
  mode: "full",
): Effect.Effect<DiffResult, DiffFailed>;
export function workingTreeDiff(
  workdir: string,
  base: DiffBaseSpec,
  mode: DiffMode,
): Effect.Effect<DiffSummary | DiffResult, DiffFailed> {
  return singleFlight(`${workdir}\0${base.kind}\0${mode}`, run(workdir, base, mode));
}
