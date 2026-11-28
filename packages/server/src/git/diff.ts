import { execFile, spawn } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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
 * The working tree diffed against a base. The owner's repository is read, never written:
 * - a TEMPORARY index, seeded from a copy of the owner's index (stat data and skip-worktree
 *   bits survive `read-tree -m`), so `.git/index` is never locked or changed. A split owner
 *   index is never read (reading it touches the shared index): plain `read-tree` instead;
 * - a TEMPORARY object dir with the owner's objects as its alternate, so nothing lands in
 *   `.git/objects` (intent-to-add records the empty blob);
 * - hooks off (`core.hooksPath=/dev/null`) and every configured filter driver emptied, so no
 *   program from the repo's config runs. A path routed through a filter is listed as
 *   `binary` ("content not diffed"): its content is never produced through a filter.
 * Every git call is async (no shell) with a timeout and a byte cap; parsers yield every
 * PARSE_YIELD_EVERY records. Logs carry a reason tag only, never a path or patch text.
 */

/** Stats and listings: at most this many bytes per git call. */
const LIST_MAX_BYTES = DIFF_MAX_FILES * 4096;
/** A patch one byte past the cap is enough to know it is too large. */
const PATCH_MAX_BYTES = DIFF_FILE_MAX_BYTES + 1;
const SMALL_MAX_BYTES = 64 * 1024;
const PARSE_YIELD_EVERY = 200;
const LSTAT_CONCURRENCY = 16;
const PATCH_CONCURRENCY = 4;
/** Paths per `git add --intent-to-add` call: well under any argv limit. */
const ADD_BATCH = 100;
/** Untracked paths past this are not even counted: the omitted count is then a lower bound. */
const UNTRACKED_COUNT_CEILING = 1_000_000;
/** One untracked record longer than this is not a path. */
const RECORD_MAX_BYTES = 64 * 1024;
const TEMP_PREFIX = "aftermath-diff-";
const SHARED_INDEX_PREFIX = "sharedindex.";
/** A temp dir this old belongs to a run that was killed: swept at boot. */
const STALE_TEMP_MS = DIFF_GIT_TIMEOUT_MS * 30;
const MODE_SYMLINK = "120000";
const MODE_SUBMODULE = "160000";
const NUL = 0;
const FILTER_KEYS = ["clean", "smudge", "process"] as const;
/** check-attr values that mean "no filter driver". */
const NO_FILTER = new Set(["unspecified", "unset", "set"]);

const APP_ENV_PREFIX = "AFTERMATH_";
const GIT_ENV_PREFIX = "GIT_";
/**
 * Every inherited GIT_* variable is dropped (they redirect the repo, index, objects, config
 * or trace output to stderr/files) except GIT_EXEC_PATH: a git installed outside its build
 * prefix may need it to find its own helpers, and it cannot point git at other repo data.
 */
const GIT_ENV_ALLOW = new Set(["GIT_EXEC_PATH"]);

/**
 * Global flags on every call: the brief's four, plus flags that keep a read-only diff from
 * running hooks, starting an fsmonitor daemon, running auto-gc or writing a shared/sparse
 * index, and that treat files over the untracked cap as binary.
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
  "-c",
  `core.bigFileThreshold=${DIFF_UNTRACKED_MAX_BYTES}`,
] as const;
/**
 * `--relative`: paths relative to the workdir, never outside it. Explicit `a/` `b/` prefixes
 * override `diff.srcPrefix`/`dstPrefix`/`noprefix`/`mnemonicPrefix` (same effect as
 * `--default-prefix`, which needs git ≥ 2.41).
 */
const DIFF_FLAGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--relative",
  "-M",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--submodule=short",
  // Never enter a submodule: its dirty check would spawn git there, under ITS config
  // (filters this run did not empty). A moved submodule commit is still reported.
  "--ignore-submodules=dirty",
] as const;

/** HEAD of the workdir, or (a card worktree) its recorded fork sha, already resolved by `diffBaseFor`. */
export type DiffBaseSpec =
  | { readonly kind: "head" }
  | {
      readonly kind: "branch-point";
      readonly branch: string;
      readonly baseRef: string | null;
      readonly sha: string;
    };
export type DiffMode = "summary" | "full";

type GitFailure = "exit" | "timeout" | "overflow" | "missing" | "unsupported";

/** Internal: why one git call did not succeed. Mapped to `DiffFailed` at the top. */
class GitRunError {
  readonly _tag = "GitRunError";
  readonly failure: GitFailure;
  constructor(failure: GitFailure) {
    this.failure = failure;
  }
}

const isExit = (e: GitRunError) => e.failure === "exit";

/** The temporary index and object dir one run works in. */
type TempRepo = {
  readonly dir: string;
  readonly indexFile: string;
  readonly objectDir: string;
};

/** The alternates list is `:`-separated; a path holding `:` or starting with `"` is C-quoted. */
const quoteAlternate = (path: string): string =>
  path.includes(":") || path.startsWith('"')
    ? `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
    : path;

/** The inherited environment, cleaned. Built once per run. */
const baseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(APP_ENV_PREFIX)) continue;
    if (key.startsWith(GIT_ENV_PREFIX) && !GIT_ENV_ALLOW.has(key)) continue;
    env[key] = value;
  }
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_LITERAL_PATHSPECS = "1";
  // A partial clone never fetches a missing object (git >= 2.44; older git: see run()).
  env.GIT_NO_LAZY_FETCH = "1";
  env.LC_ALL = "C";
  return env;
};

/** The env for temp-index calls: temp index and objects, and every filter driver emptied. */
const tempEnv = (
  base: NodeJS.ProcessEnv,
  temp: TempRepo,
  ownerObjectDir: string,
  filterDrivers: ReadonlySet<string>,
): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {
    ...base,
    GIT_INDEX_FILE: temp.indexFile,
    GIT_OBJECT_DIRECTORY: temp.objectDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: quoteAlternate(ownerObjectDir),
  };
  // GIT_CONFIG_COUNT/KEY/VALUE rather than `-c`: a driver name may hold `=`.
  let n = 0;
  for (const driver of filterDrivers) {
    for (const key of FILTER_KEYS) {
      env[`GIT_CONFIG_KEY_${n}`] = `filter.${driver}.${key}`;
      env[`GIT_CONFIG_VALUE_${n}`] = "";
      n++;
    }
    env[`GIT_CONFIG_KEY_${n}`] = `filter.${driver}.required`;
    env[`GIT_CONFIG_VALUE_${n}`] = "false";
    n++;
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
};

type ErrnoLike = { code?: unknown; killed?: boolean; signal?: unknown };

type RunOpts = {
  readonly env: NodeJS.ProcessEnv;
  readonly maxBuffer: number;
  readonly input?: string | Buffer;
};

/**
 * Starting a child process is synchronous work on the event loop (fork/exec setup), several
 * milliseconds each on a loaded machine. Spawns are therefore serialized one per macrotask
 * across every run: a burst of patch calls never stacks several spawns into one loop turn.
 */
let spawnTurn: Promise<void> = Promise.resolve();
const nextSpawnTurn = Effect.promise(() => {
  const turn = spawnTurn.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
  spawnTurn = turn;
  return turn;
});

/** One git call: stdout as bytes. Interrupting the fiber kills the child. */
const runGit = (
  workdir: string,
  args: readonly string[],
  opts: RunOpts,
): Effect.Effect<Buffer, GitRunError> =>
  nextSpawnTurn.pipe(Effect.andThen(spawnGit(workdir, args, opts)));

const spawnGit = (
  workdir: string,
  args: readonly string[],
  opts: RunOpts,
): Effect.Effect<Buffer, GitRunError> =>
  Effect.callback<Buffer, GitRunError>((resume, signal) => {
    const child = execFile(
      "git",
      ["-C", workdir, ...GLOBAL_FLAGS, ...args],
      {
        cwd: workdir,
        env: opts.env,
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
            : e.failure === "unsupported"
              ? "unsupported-repo"
              : "git-error",
  });

/** A filesystem step of the run itself (temp dir) failing reads as a git-error, never a defect. */
const io = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: () => new GitRunError("exit") });

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** A path's bytes as text. A name that is not valid UTF-8 gets a lossy placeholder name. */
const decodePath = (buf: Buffer): { text: string; lossy: boolean } => {
  try {
    return { text: utf8.decode(buf), lossy: false };
  } catch {
    return { text: buf.toString("utf8"), lossy: true };
  }
};

type Tokens = { tokens: string[]; lossy: Set<string> };

/** NUL-separated records as strings, yielding every PARSE_YIELD_EVERY records. */
const splitNul = (buf: Buffer): Effect.Effect<Tokens> =>
  Effect.gen(function* () {
    const tokens: string[] = [];
    const lossy = new Set<string>();
    let start = 0;
    while (start < buf.length) {
      let end = buf.indexOf(NUL, start);
      if (end === -1) end = buf.length;
      const d = decodePath(buf.subarray(start, end));
      tokens.push(d.text);
      if (d.lossy) lossy.add(d.text);
      start = end + 1;
      if (tokens.length % PARSE_YIELD_EVERY === 0) yield* Effect.yieldNow;
    }
    return { tokens, lossy };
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
          additions:
            prev.additions === null || additions === null ? null : prev.additions + additions,
          deletions:
            prev.deletions === null || deletions === null ? null : prev.deletions + deletions,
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

/** Listed, but no line counts and no patch: content not diffed. */
const opaque = (path: string, status: DiffFile["status"], kind: DiffFile["kind"]): DiffFile => ({
  path,
  status,
  kind,
  additions: null,
  deletions: null,
  patch: null,
});

/** A branch-point base is the sha `diffBaseFor` resolved; HEAD is read here. */
const resolveBaseSha = (workdir: string, env: NodeJS.ProcessEnv, base: DiffBaseSpec) =>
  base.kind === "branch-point"
    ? Effect.succeed<string | null>(base.sha)
    : resolveHeadSha(workdir, env);

const resolveHeadSha = (workdir: string, env: NodeJS.ProcessEnv) =>
  runGit(workdir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {
    env,
    maxBuffer: SMALL_MAX_BYTES,
  }).pipe(
    Effect.map((out): string | null => out.toString("utf8").trim() || null),
    // An unborn branch exits non-zero: no base commit.
    Effect.catchIf(isExit, () => Effect.succeed(null)),
  );

/** GIT_NO_LAZY_FETCH is honoured from this version on. */
const NO_LAZY_FETCH_MIN: readonly [number, number] = [2, 44];
const TRUE_VALUES = new Set(["true", "yes", "on", "1"]);

/** Whether the repo is a partial clone (missing objects would be fetched on demand). */
const isPartialClone = (workdir: string, env: NodeJS.ProcessEnv) =>
  runGit(
    workdir,
    ["config", "-z", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"],
    { env, maxBuffer: SMALL_MAX_BYTES },
  ).pipe(
    Effect.catchIf(isExit, () => Effect.succeed(Buffer.alloc(0))), // exit 1: neither set
    Effect.flatMap(splitNul),
    Effect.map(({ tokens }) =>
      tokens.some((entry) => {
        const nl = entry.indexOf("\n");
        const key = nl === -1 ? entry : entry.slice(0, nl);
        const value = nl === -1 ? "true" : entry.slice(nl + 1).toLowerCase();
        return key === "extensions.partialclone" ? value !== "" : TRUE_VALUES.has(value);
      }),
    ),
  );

let gitVersion: readonly [number, number] | null = null;
/** `git version` as [major, minor], cached for the process. Unparseable reads as [0, 0]. */
const gitVersionOf = (workdir: string, env: NodeJS.ProcessEnv) =>
  gitVersion !== null
    ? Effect.succeed(gitVersion)
    : runGit(workdir, ["version"], { env, maxBuffer: SMALL_MAX_BYTES }).pipe(
        Effect.map((out) => {
          const m = /(\d+)\.(\d+)/.exec(out.toString("utf8"));
          const v: readonly [number, number] = m ? [Number(m[1]), Number(m[2])] : [0, 0];
          gitVersion = v;
          return v;
        }),
      );

const versionAtLeast = (v: readonly [number, number], min: readonly [number, number]) =>
  v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);

/** Names of every filter driver configured at any scope (read-only `git config`). */
const filterDriversOf = (workdir: string, env: NodeJS.ProcessEnv) =>
  runGit(
    workdir,
    ["config", "--name-only", "-z", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
    { env, maxBuffer: LIST_MAX_BYTES },
  ).pipe(
    Effect.catchIf(isExit, () => Effect.succeed(Buffer.alloc(0))), // exit 1: none configured
    Effect.flatMap(splitNul),
    Effect.map(({ tokens }) => {
      const drivers = new Set<string>();
      for (const name of tokens) {
        const trimmed = name.replace(/\n$/, "");
        const last = trimmed.lastIndexOf(".");
        if (trimmed.startsWith("filter.") && last > "filter.".length) {
          drivers.add(trimmed.slice("filter.".length, last));
        }
      }
      return drivers;
    }),
  );

type Untracked = { records: Buffer[]; rest: number };

/**
 * `ls-files --others` streamed: the first DIFF_MAX_FILES records are kept (git lists them
 * sorted), the rest only counted, up to UNTRACKED_COUNT_CEILING, where git is stopped. A huge
 * untracked tree therefore never fails the diff.
 */
const listUntracked = (
  workdir: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<Untracked, GitRunError> =>
  nextSpawnTurn.pipe(Effect.andThen(streamUntracked(workdir, env)));

const streamUntracked = (
  workdir: string,
  env: NodeJS.ProcessEnv,
): Effect.Effect<Untracked, GitRunError> =>
  Effect.callback<Untracked, GitRunError>((resume, signal) => {
    const records: Buffer[] = [];
    let partial: Buffer[] = [];
    let partialLen = 0;
    let rest = 0;
    let settled = false;
    let stopped = false;
    let failure: GitFailure | null = null;
    const child = spawn(
      "git",
      ["-C", workdir, ...GLOBAL_FLAGS, "ls-files", "--others", "--exclude-standard", "-z"],
      { cwd: workdir, env, windowsHide: true, signal, stdio: ["ignore", "pipe", "ignore"] },
    );
    const timer = setTimeout(() => {
      failure = "timeout";
      child.kill("SIGTERM");
    }, DIFF_GIT_TIMEOUT_MS);
    const finish = (result: Effect.Effect<Untracked, GitRunError>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resume(result);
    };
    const stop = (why: GitFailure | null) => {
      if (why !== null) failure = why;
      else stopped = true;
      child.kill("SIGTERM");
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure !== null || stopped) return;
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(NUL, start);
        if (records.length >= DIFF_MAX_FILES) {
          // Past the listed ones: count separators only, keep nothing.
          if (end === -1) break;
          rest++;
          start = end + 1;
          if (rest >= UNTRACKED_COUNT_CEILING) return stop(null);
          continue;
        }
        const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
        partialLen += piece.length;
        if (partialLen > RECORD_MAX_BYTES) return stop("overflow");
        partial.push(piece);
        if (end === -1) break;
        records.push(Buffer.concat(partial, partialLen));
        partial = [];
        partialLen = 0;
        start = end + 1;
      }
    });
    child.on("error", (err: ErrnoLike) => {
      // A spawn failure may not be followed by "close": settle here.
      finish(Effect.fail(new GitRunError(err.code === "ENOENT" ? "missing" : (failure ?? "exit"))));
    });
    child.on("close", (code) => {
      if (failure !== null) return finish(Effect.fail(new GitRunError(failure)));
      if (stopped || code === 0) return finish(Effect.succeed({ records, rest }));
      finish(Effect.fail(new GitRunError("exit")));
    });
  });

type UntrackedPlan = {
  /** Added to the temp index with intent-to-add, so they diff (and rename) like tracked files. */
  toAdd: string[];
  /** Listed without a diff: nested repositories, files over the cap, non-UTF-8 names. */
  extra: DiffFile[];
  /** Untracked paths past DIFF_MAX_FILES: counted, never listed. */
  omitted: number;
};

const planUntracked = (workdir: string, untracked: Untracked) =>
  Effect.gen(function* () {
    const extra: DiffFile[] = [];
    const files: string[] = [];
    let n = 0;
    for (const record of untracked.records) {
      const { text, lossy } = decodePath(record);
      const nested = text.endsWith("/");
      const path = nested ? text.slice(0, -1) : text;
      if (!isSafeRelative(path)) continue;
      if (nested) extra.push(opaque(path, "added", "nested-repo"));
      else if (lossy) extra.push(opaque(path, "added", "binary")); // cannot be addressed by name
      else files.push(path);
      if (++n % PARSE_YIELD_EVERY === 0) yield* Effect.yieldNow;
    }
    const classified = yield* Effect.forEach(
      files,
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
    files.forEach((path, idx) => {
      const c = classified[idx];
      if (c === "add") toAdd.push(path);
      else if (c === "too-large") extra.push(opaque(path, "added", "too-large"));
    });
    return { toAdd, extra, omitted: untracked.rest } satisfies UntrackedPlan;
  });

/** Intent-to-add in batches; a batch that fails (a file vanished) is retried path by path. */
const addIntentToAdd = (workdir: string, env: NodeJS.ProcessEnv, paths: readonly string[]) =>
  Effect.gen(function* () {
    const opts = { env, maxBuffer: LIST_MAX_BYTES };
    for (let i = 0; i < paths.length; i += ADD_BATCH) {
      const batch = paths.slice(i, i + ADD_BATCH);
      const ok = yield* runGit(workdir, ["add", "--intent-to-add", "--", ...batch], opts).pipe(
        Effect.as(true),
        Effect.catchIf(isExit, () => Effect.succeed(false)),
      );
      if (ok) continue;
      for (const path of batch) {
        yield* runGit(workdir, ["add", "--intent-to-add", "--", path], opts).pipe(
          Effect.catchIf(isExit, () => Effect.succeed(Buffer.alloc(0))),
        );
      }
    }
  });

/** Paths the owner's index holds as conflicted. Read-only: owner env, optional locks off. */
const unmergedPaths = (workdir: string, env: NodeJS.ProcessEnv) =>
  runGit(workdir, ["ls-files", "-u", "-z"], { env, maxBuffer: LIST_MAX_BYTES }).pipe(
    Effect.flatMap(splitNul),
    Effect.map(({ tokens }) => {
      const set = new Set<string>();
      for (const r of tokens) {
        const tab = r.indexOf("\t");
        if (tab !== -1) set.add(r.slice(tab + 1));
      }
      return set;
    }),
  );

/** Of `paths`, those whose `filter` attribute names a configured (now emptied) driver. */
const filteredPaths = (
  workdir: string,
  env: NodeJS.ProcessEnv,
  drivers: ReadonlySet<string>,
  paths: readonly string[],
) =>
  Effect.gen(function* () {
    const filtered = new Set<string>();
    if (drivers.size === 0 || paths.length === 0) return filtered;
    const out = yield* runGit(workdir, ["check-attr", "-z", "--stdin", "filter"], {
      env,
      maxBuffer: LIST_MAX_BYTES * 2,
      input: paths.join("\0") + "\0",
    });
    const { tokens } = yield* splitNul(out);
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const path = tokens[i];
      const value = tokens[i + 2];
      if (path !== undefined && value !== undefined && !NO_FILTER.has(value) && drivers.has(value)) {
        filtered.add(path);
      }
    }
    return filtered;
  });

/**
 * The temp index, seeded from a copy of the owner's index so `read-tree -m` keeps the stat
 * data (no full re-hash) and the skip-worktree bits (a sparse checkout is not "deleted").
 * A missing or conflicted owner index falls back to a plain `read-tree`.
 */
const seedIndex = (
  workdir: string,
  env: NodeJS.ProcessEnv,
  temp: TempRepo,
  ownerIndex: string,
  baseTree: string,
) =>
  Effect.gen(function* () {
    const opts = { env, maxBuffer: SMALL_MAX_BYTES };
    // The copy keeps the owner's index mtime: git's racy-clean check compares entry mtimes
    // with the index file's own, so a fresh mtime would let a same-second, same-size edit
    // look clean.
    const copied = yield* Effect.promise(async () => {
      try {
        const owner = await stat(ownerIndex);
        await copyFile(ownerIndex, temp.indexFile);
        await utimes(temp.indexFile, owner.atime, owner.mtime);
        return true;
      } catch {
        return false;
      }
    });
    if (copied) {
      const merged = yield* runGit(workdir, ["read-tree", "-m", baseTree], opts).pipe(
        Effect.as(true),
        Effect.catchIf(isExit, () => Effect.succeed(false)),
      );
      if (merged) return;
      yield* io(() => rm(temp.indexFile, { force: true }));
    }
    yield* runGit(workdir, ["read-tree", baseTree], opts);
  });

type Collected = { entries: DiffFile[]; omittedUntracked: number };

type RunCtx = {
  readonly workdir: string;
  /**
   * The owner's index may be split (a `sharedindex.*` file sits next to it). Git refreshes a
   * shared index's mtime whenever it READS it, so then the owner's index is never read at
   * all: no seeding (plain `read-tree`) and no unmerged lookup.
   */
  readonly ownerIndexSplit: boolean;
  readonly ownerEnv: NodeJS.ProcessEnv;
  readonly env: NodeJS.ProcessEnv;
  readonly baseTree: string;
};

/** Every changed file, sorted by path, with counts and no patch. Runs inside the temp index. */
const collect = (ctx: RunCtx, temp: TempRepo, ownerIndex: string, drivers: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const { workdir, env, baseTree } = ctx;
    const listOpts = { env, maxBuffer: LIST_MAX_BYTES };
    if (ctx.ownerIndexSplit) yield* runGit(workdir, ["read-tree", baseTree], listOpts);
    else yield* seedIndex(workdir, env, temp, ownerIndex, baseTree);
    const plan = yield* planUntracked(workdir, yield* listUntracked(workdir, env));
    yield* addIntentToAdd(workdir, env, plan.toAdd);

    // Independent read-only git calls run side by side (the review's first paint waits on them).
    const [numstatOut, rawOut, unmerged] = yield* Effect.all(
      [
        runGit(workdir, ["diff", ...DIFF_FLAGS, "--numstat", "-z", baseTree], listOpts),
        runGit(workdir, ["diff", ...DIFF_FLAGS, "--raw", "-z", baseTree], listOpts),
        ctx.ownerIndexSplit
          ? Effect.succeed(new Set<string>())
          : unmergedPaths(workdir, ctx.ownerEnv),
      ],
      { concurrency: "unbounded" },
    );
    const stats = yield* parseNumstat((yield* splitNul(numstatOut)).tokens);
    const rawTokens = yield* splitNul(rawOut);
    const raw = yield* parseRaw(rawTokens.tokens);
    const filtered = yield* filteredPaths(
      workdir,
      env,
      drivers,
      raw.filter((r) => !rawTokens.lossy.has(r.path)).map((r) => r.path),
    );

    const entries: DiffFile[] = [];
    let n = 0;
    for (const r of raw) {
      if (!isSafeRelative(r.path)) continue;
      const s = stats.get(r.path);
      const status = unmerged.has(r.path) ? ("unmerged" as const) : r.status;
      const lossy = rawTokens.lossy.has(r.path) || (r.oldPath !== undefined && rawTokens.lossy.has(r.oldPath));
      const base: DiffFile =
        lossy || filtered.has(r.path)
          ? opaque(r.path, status, "binary") // non-UTF-8 name, or content behind a filter
          : {
              path: r.path,
              status,
              kind: kindFor(r.mode, s),
              additions: s?.additions ?? null,
              deletions: s?.deletions ?? null,
              patch: null,
            };
      entries.push(
        r.oldPath !== undefined && isSafeRelative(r.oldPath) ? { ...base, oldPath: r.oldPath } : base,
      );
      if (++n % PARSE_YIELD_EVERY === 0) yield* Effect.yieldNow;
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

/** Files per batched `git diff` call: one process, its output split per file. */
const BATCH_FILES = 50;
/** A batch's output cap: past the total cap anyway, so an overflow means "split it up". */
const BATCH_MAX_BYTES = DIFF_TOTAL_MAX_BYTES + DIFF_FILE_MAX_BYTES;
/**
 * A file with this many changed lines likely passes DIFF_FILE_MAX_BYTES on its own: it gets
 * its own call (killed at the cap) so it cannot overflow a whole batch.
 */
const SOLO_CHANGED_LINES = 4000;
const HEADER = Buffer.from("diff --git ");
const NEWLINE_HEADER = Buffer.from("\ndiff --git ");

type PatchOutcome = { patch: Buffer } | { tooLarge: true };

/** git's C-style quoting of one header name (quote_c_style; quotepath=off keeps bytes >= 0x80). */
const C_ESCAPES: Record<number, string> = {
  7: "\\a",
  8: "\\b",
  9: "\\t",
  10: "\\n",
  11: "\\v",
  12: "\\f",
  13: "\\r",
  34: '\\"',
  92: "\\\\",
};
const quoteName = (name: string): string => {
  const bytes = Buffer.from(name, "utf8");
  let needs = false;
  for (const b of bytes) {
    if (b < 0x20 || b === 0x22 || b === 0x5c || b === 0x7f) {
      needs = true;
      break;
    }
  }
  if (!needs) return name;
  const parts: string[] = ['"'];
  let run: number[] = [];
  const flush = () => {
    if (run.length > 0) parts.push(Buffer.from(run).toString("utf8"));
    run = [];
  };
  for (const b of bytes) {
    const esc = C_ESCAPES[b];
    if (esc !== undefined) {
      flush();
      parts.push(esc);
    } else if (b < 0x20 || b === 0x7f) {
      flush();
      parts.push(`\\${b.toString(8).padStart(3, "0")}`);
    } else {
      run.push(b);
    }
  }
  flush();
  parts.push('"');
  return parts.join("");
};

/** The exact first line git writes for this file's patch (a type change writes it twice). */
const headerOf = (f: DiffFile): string =>
  `diff --git ${quoteName(`a/${f.oldPath ?? f.path}`)} ${quoteName(`b/${f.path}`)}`;

const outcomeOf = (patch: Buffer): PatchOutcome =>
  patch.length > DIFF_FILE_MAX_BYTES ? { tooLarge: true } : { patch };

const diffArgs = (ctx: RunCtx, files: readonly DiffFile[]) => [
  "diff",
  ...DIFF_FLAGS,
  ctx.baseTree,
  "--",
  ...files.flatMap((f) => (f.oldPath !== undefined ? [f.oldPath, f.path] : [f.path])),
];

/** One file, one call: the fallback, and the path for a file too big to share a batch. */
const patchOf = (ctx: RunCtx, f: DiffFile) =>
  runGit(ctx.workdir, diffArgs(ctx, [f]), { env: ctx.env, maxBuffer: PATCH_MAX_BYTES }).pipe(
    Effect.map(outcomeOf),
    Effect.catchIf(
      (e: GitRunError) => e.failure === "overflow",
      () => Effect.succeed<PatchOutcome>({ tooLarge: true }),
    ),
  );

/**
 * Splits a multi-file patch at every line that starts with `diff --git `. Only git writes such
 * a line: every content line starts with ` `, `+`, `-`, `\` or `@@`, and a name holding a
 * newline is C-quoted, so a file can never fake one. Each section is assigned by its WHOLE
 * header line, compared with the header computed for the expected files (never parsed out
 * of it). Null when any section matches no expected file: the caller falls back per file.
 */
const splitBatch = (out: Buffer, files: readonly DiffFile[]): Map<DiffFile, Buffer> | null => {
  const byHeader = new Map<string, DiffFile>();
  for (const f of files) byHeader.set(headerOf(f), f);
  const starts: number[] = [];
  if (out.length > 0) {
    if (out.subarray(0, HEADER.length).equals(HEADER)) starts.push(0);
    else return null;
  }
  let at = out.indexOf(NEWLINE_HEADER);
  while (at !== -1) {
    starts.push(at + 1);
    at = out.indexOf(NEWLINE_HEADER, at + 1);
  }
  const pieces = new Map<DiffFile, Buffer[]>();
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i]!;
    const end = starts[i + 1] ?? out.length;
    const eol = out.indexOf(0x0a, start);
    const header = out.toString("utf8", start, eol === -1 || eol > end ? end : eol);
    const f = byHeader.get(header);
    if (f === undefined) return null;
    const list = pieces.get(f) ?? [];
    list.push(out.subarray(start, end));
    pieces.set(f, list);
  }
  const result = new Map<DiffFile, Buffer>();
  for (const [f, list] of pieces) result.set(f, list.length === 1 ? list[0]! : Buffer.concat(list));
  return result;
};

/** Patches for a batch of files from ONE git call; per-file calls if it cannot be split. */
const patchBatch = (ctx: RunCtx, files: readonly DiffFile[]) =>
  Effect.gen(function* () {
    const perFile = () =>
      Effect.forEach(files, (f) => patchOf(ctx, f).pipe(Effect.map((o) => [f, o] as const)));
    if (files.length === 1) return yield* perFile();
    const out = yield* runGit(ctx.workdir, diffArgs(ctx, files), {
      env: ctx.env,
      maxBuffer: BATCH_MAX_BYTES,
    }).pipe(
      Effect.map((b): Buffer | null => b),
      Effect.catchIf(
        (e: GitRunError) => e.failure === "overflow",
        () => Effect.succeed(null),
      ),
    );
    const split = out === null ? null : splitBatch(out, files);
    if (split === null) return yield* perFile();
    const results: (readonly [DiffFile, PatchOutcome])[] = [];
    const missing: DiffFile[] = [];
    for (const f of files) {
      const patch = split.get(f);
      if (patch === undefined) missing.push(f);
      else results.push([f, outcomeOf(patch)] as const);
    }
    // A file the batch had no section for (rename pairing differed inside the batch): alone.
    for (const f of missing) results.push([f, yield* patchOf(ctx, f)] as const);
    return results;
  });

/**
 * Patches for the requested listed files (all of them when `requested` is null). Work units
 * are batches of up to BATCH_FILES files in path order (a very large file is a unit of its
 * own), PATCH_CONCURRENCY units at a time. The caps are applied afterwards in path order, so
 * the result does not depend on completion order: once the running total would pass
 * DIFF_TOTAL_MAX_BYTES, that file and every later requested one is `total-cap`. As soon as
 * the completed in-order prefix passes the cap, no further unit is started. A patchable file
 * that was not requested is `not-requested`.
 */
const withPatches = (ctx: RunCtx, listed: DiffFile[], requested: ReadonlySet<string> | null) =>
  Effect.gen(function* () {
    const wanted = (f: DiffFile) =>
      PATCHABLE.has(f.kind) && (requested === null || requested.has(f.path));
    const units: number[][] = [];
    let batch: number[] = [];
    listed.forEach((f, i) => {
      if (!wanted(f)) return;
      const lines = (f.additions ?? 0) + (f.deletions ?? 0);
      if (lines >= SOLO_CHANGED_LINES) {
        if (batch.length > 0) units.push(batch);
        units.push([i]);
        batch = [];
        return;
      }
      batch.push(i);
      if (batch.length === BATCH_FILES) {
        units.push(batch);
        batch = [];
      }
    });
    if (batch.length > 0) units.push(batch);

    /** undefined: not done yet; null: no patch (skipped after the cap tripped). */
    const outcomes = new Map<number, PatchOutcome | null>();
    const order = units.flat();
    let prefix = 0;
    let prefixTotal = 0;
    let stop = false;
    const advance = () => {
      while (prefix < order.length && outcomes.has(order[prefix]!)) {
        const done = outcomes.get(order[prefix]!);
        if (done != null && "patch" in done) {
          prefixTotal += done.patch.length;
          if (prefixTotal > DIFF_TOTAL_MAX_BYTES) stop = true;
        }
        prefix++;
      }
    };
    const indexOf = new Map<DiffFile, number>();
    listed.forEach((f, i) => indexOf.set(f, i));
    yield* Effect.forEach(
      units,
      (unit) =>
        Effect.suspend(() => {
          if (stop) {
            return Effect.sync(() => {
              for (const i of unit) outcomes.set(i, null);
              advance();
            });
          }
          return patchBatch(
            ctx,
            unit.map((i) => listed[i]!),
          ).pipe(
            Effect.tap((pairs) =>
              Effect.sync(() => {
                for (const [f, o] of pairs) outcomes.set(indexOf.get(f)!, o);
                advance();
              }),
            ),
          );
        }),
      { concurrency: PATCH_CONCURRENCY, discard: true },
    );

    const out: DiffFile[] = [];
    let total = 0;
    let capped = false;
    for (let i = 0; i < listed.length; i++) {
      const f = listed[i]!;
      if (!PATCHABLE.has(f.kind)) {
        out.push(f);
        continue;
      }
      if (!wanted(f)) {
        out.push({ ...f, patch: null, omitted: "not-requested" });
        continue;
      }
      // A requested file with no outcome was skipped after the cap tripped earlier in order.
      const o = outcomes.get(i) ?? null;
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
        // An empty patch carries nothing to show: null, never "".
        out.push({ ...f, patch: o.patch.length === 0 ? null : o.patch.toString("utf8") });
      }
      if (i % PARSE_YIELD_EVERY === PARSE_YIELD_EVERY - 1) yield* Effect.yieldNow;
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
  requested: ReadonlySet<string> | null,
): Effect.Effect<DiffSummary | DiffResult, DiffFailed> =>
  Effect.gen(function* () {
    if (!(yield* isDirectory(workdir))) return { state: "missing" as const };
    const ownerEnv = baseEnv();
    const small = { env: ownerEnv, maxBuffer: SMALL_MAX_BYTES };
    const top = yield* runGit(workdir, ["rev-parse", "--show-toplevel"], small).pipe(
      Effect.as(true),
      Effect.catchIf(isExit, () => Effect.succeed(false)),
    );
    if (!top) return { state: "no-git" as const };
    // A partial clone on a git that ignores GIT_NO_LAZY_FETCH could fetch (network, and the
    // repo's ssh/credential/uploadpack config): refused, fail closed.
    if (yield* isPartialClone(workdir, ownerEnv)) {
      const version = yield* gitVersionOf(workdir, ownerEnv);
      if (!versionAtLeast(version, NO_LAZY_FETCH_MIN)) {
        return yield* Effect.fail(new GitRunError("unsupported"));
      }
    }

    // Independent read-only lookups, side by side.
    const [sha, gitPaths, drivers] = yield* Effect.all(
      [
        resolveBaseSha(workdir, ownerEnv, base),
        runGit(
          workdir,
          ["rev-parse", "--path-format=absolute", "--git-path", "objects", "--git-path", "index"],
          small,
        ),
        filterDriversOf(workdir, ownerEnv),
      ],
      { concurrency: "unbounded" },
    );
    // The empty tree of this repo's hash algorithm; `hash-object` without -w writes nothing.
    const baseTree =
      sha ??
      (yield* runGit(workdir, ["hash-object", "-t", "tree", "--stdin"], { ...small, input: "" }))
        .toString("utf8")
        .trim();
    const diffBase =
      base.kind === "branch-point"
        ? { kind: "branch-point" as const, branch: base.branch, baseRef: base.baseRef, sha: base.sha }
        : { kind: "head" as const, sha };
    const [ownerObjectDir = "", ownerIndex = ""] = gitPaths.toString("utf8").split("\n");
    const ownerIndexSplit = yield* Effect.promise(() =>
      readdir(dirname(ownerIndex)).then(
        (names) => names.some((n) => n.startsWith(SHARED_INDEX_PREFIX)),
        () => true, // unreadable: assume split, never read the owner's index
      ),
    );

    const tempDir = yield* io(() => mkdtemp(join(tmpdir(), TEMP_PREFIX)));
    const temp: TempRepo = {
      dir: tempDir,
      indexFile: join(tempDir, "index"),
      objectDir: join(tempDir, "objects"),
    };
    const ctx: RunCtx = {
      workdir,
      ownerIndexSplit,
      ownerEnv,
      env: tempEnv(ownerEnv, temp, ownerObjectDir, drivers),
      baseTree,
    };
    return yield* Effect.gen(function* () {
      yield* io(() => mkdir(temp.objectDir));
      const collected = yield* collect(ctx, temp, ownerIndex, drivers);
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
      const files = yield* withPatches(ctx, listed, requested);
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
    Effect.tapError((e) => Effect.sync(() => console.error(`[server] diff failed: ${e.reason}`))),
  );

type Outcome = DiffSummary | DiffResult;
type Slot = {
  running: Deferred.Deferred<Outcome, DiffFailed>;
  /** False until the running run's fiber has begun reading the tree. */
  started: boolean;
  /** Shared by every caller that arrived while `running` was in flight. */
  trailing: Deferred.Deferred<Outcome, DiffFailed> | null;
};

/**
 * Single flight per (workdir, base, mode). A caller joins a run only if the run has not
 * started reading yet (same-tick callers: three panels at the end of a turn); one that arrives
 * while a run is in flight may have seen a newer tree, so it waits for ONE trailing run shared
 * by every such latecomer, never the older result.
 */
const slots = new Map<string, Slot>();

const singleFlight = (key: string, effect: Effect.Effect<Outcome, DiffFailed>) =>
  Effect.suspend((): Effect.Effect<Outcome, DiffFailed> => {
    const existing = slots.get(key);
    if (existing !== undefined) {
      if (!existing.started) return Deferred.await(existing.running);
      if (existing.trailing === null) existing.trailing = Deferred.makeUnsafe();
      return Deferred.await(existing.trailing);
    }
    const slot: Slot = { running: Deferred.makeUnsafe(), started: false, trailing: null };
    slots.set(key, slot);
    const loop = (deferred: Deferred.Deferred<Outcome, DiffFailed>): Effect.Effect<void> =>
      Effect.sync(() => {
        slot.started = true;
      }).pipe(
        Effect.andThen(effect),
        Effect.exit,
        Effect.flatMap((exit) => Deferred.done(deferred, exit)),
        Effect.andThen(
          Effect.suspend(() => {
            const next = slot.trailing;
            if (next === null) {
              slots.delete(key);
              return Effect.void;
            }
            slot.running = next;
            slot.started = false;
            slot.trailing = null;
            return loop(next);
          }),
        ),
      );
    // Detached: a caller that goes away does not cancel the run the others are waiting on.
    return Effect.forkDetach(
      loop(slot.running).pipe(
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            if (slots.get(key) === slot) slots.delete(key);
          }).pipe(
            Effect.andThen(Deferred.interrupt(slot.running)),
            Effect.andThen(slot.trailing === null ? Effect.void : Deferred.interrupt(slot.trailing)),
          ),
        ),
      ),
    ).pipe(Effect.andThen(Deferred.await(slot.running)));
  });

export function workingTreeDiff(
  workdir: string,
  base: DiffBaseSpec,
  mode: "summary",
): Effect.Effect<DiffSummary, DiffFailed>;
/**
 * Full mode lists every file; with `paths`, only those files get a patch (the client asks for
 * the visible ones first) and the other patchable files are `omitted: "not-requested"`.
 */
export function workingTreeDiff(
  workdir: string,
  base: DiffBaseSpec,
  mode: "full",
  paths?: readonly string[],
): Effect.Effect<DiffResult, DiffFailed>;
export function workingTreeDiff(
  workdir: string,
  base: DiffBaseSpec,
  mode: DiffMode,
  paths?: readonly string[],
): Effect.Effect<Outcome, DiffFailed> {
  const requested = mode === "full" && paths !== undefined ? [...new Set(paths)].sort() : null;
  return singleFlight(
    `${workdir}\0${JSON.stringify(base)}\0${mode}\0${JSON.stringify(requested)}`,
    run(workdir, base, mode, requested === null ? null : new Set(requested)),
  );
}

/**
 * Removes `aftermath-diff-*` temp dirs left by a run that was killed (a crash, SIGKILL, or a
 * shutdown that did not wait for a detached run). Only dirs older than STALE_TEMP_MS, so a
 * live run of another server instance is left alone. Never fails.
 */
export const sweepStaleDiffTemps: Effect.Effect<void> = Effect.promise(async () => {
  const root = tmpdir();
  const names = await readdir(root).catch((): string[] => []);
  const cutoff = Date.now() - STALE_TEMP_MS;
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(root, name);
    const s = await lstat(path).catch(() => null);
    if (s === null || !s.isDirectory() || s.mtimeMs > cutoff) continue;
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
});
