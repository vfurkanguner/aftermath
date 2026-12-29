import { copyFile, lstat, mkdir, readdir, readFile, rm, rmdir, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { TURN_CHANGES_MAX_FILES, type TurnChanges, TurnUndoRefused } from "@aftermath/contracts";
import { Effect, Semaphore } from "effect";
import { harnessGit, type HarnessGit } from "../git/worktree.js";

/*
 * What a turn changed in its folder, and its undo.
 *
 * A checkpoint is the folder as a git tree: the owner's index copied to one of our own, tracked
 * changes and small untracked files added to it. One is taken before the agent starts and one after
 * it ends; their difference is the turn's changes. Everything we write (index, objects) goes into
 * `<store>/<threadId>/<turnId>/`, with the repository's objects as a read-only alternate: its index,
 * refs and object store are never touched.
 *
 * Undo puts back exactly the files that differ between the two, and only when each of them is still
 * as the turn left it. It refuses, changing nothing, on anything else: a commit since, a turn
 * running in the folder, another thread's turn that ran there at the same time.
 *
 * A turn never fails for its checkpoint: any problem means no changes card.
 */

const SNAPSHOT_TIMEOUT_MS = 10_000;
/** File lists: a repository with tens of thousands of scattered untracked or ignored files. */
const LIST_MAX_BYTES = 16 * 1024 * 1024;
/**
 * Untracked files past these are left out of the trees. A file can enter or leave a tree without the
 * turn having made or removed it (an edited `.gitignore`, a file that shrank, the cap), so `end`
 * offers no undo when one did.
 */
const UNTRACKED_MAX_FILES = 2_000;
const UNTRACKED_MAX_BYTES = 1024 * 1024;
/** Turns per thread whose changes can be undone. */
const KEEP_TURNS = 20;
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SAFE_ID = /^[\w-]{1,80}$/;
const SUBMODULE = "160000";
const META = "meta.json";
/** A turn on several repositories has a checkpoint in each: `<turnId>-<repoId>`, the project's own `<turnId>`. */
export const repoCheckpointId = (turnId: string, repoId: string): string => `${turnId}-${repoId}`;
const TURN_ID_CHARS = 36;
const NO_FILTER = new Set(["unspecified", "unset", "set"]);
/** The app's own folder in a project (card worktrees live there). */
const PATHS = ["--", ".", ":(exclude,top).aftermath"] as const;

export interface TurnFolder {
  /** The project's checkout. */
  readonly root: string;
  /** Where the thread works: the checkout itself, or one of its worktrees. */
  readonly cwd: string;
}

interface Folder {
  readonly git: HarnessGit;
  readonly dir: string;
  readonly alternate: string;
  readonly index: string;
}

interface Active {
  readonly turnId: string;
  readonly cwd: string;
  /** Another turn ran in the same folder while this one did. */
  shared: boolean;
}

interface Before {
  readonly folder: Folder;
  readonly store: string;
  readonly head: string;
  readonly tree: string;
  /** Files that were there but are not in the tree (ignored, large, past the cap), `x/` a whole folder; null: too many to list. */
  readonly left: ReadonlySet<string> | null;
  /** When it was taken: a file made before is not the turn's, wherever it is now. */
  readonly at: number;
}

interface Meta {
  readonly cwd: string;
  readonly head: string;
  readonly before: string;
  readonly after: string;
}

interface Change {
  readonly path: string;
  readonly status: "added" | "modified" | "deleted";
  readonly undoable: boolean;
}

const splitZ = (out: string): string[] => out.split("\0").filter((s) => s !== "");
const isInside = (path: string): boolean => path !== "" && !path.startsWith("/") && !path.split("/").some((s) => s === ".." || s === "" || s === ".git");
const lstatOrNull = (path: string) => lstat(path).catch(() => null);
const io = <A>(f: () => Promise<A>): Effect.Effect<A> => Effect.promise(f);
const refused = (reason: TurnUndoRefused["reason"], file?: string) => new TurnUndoRefused(file === undefined ? { reason } : { reason, file });

export const makeCheckpoints = (storeRoot: string, log: (line: string) => Effect.Effect<void>) => {
  const active = new Map<string, Active>();
  /** One at a time per folder: a snapshot, a turn's entry, an undo. */
  const locks = new Map<string, Semaphore.Semaphore>();
  const locked = <A, E>(cwd: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> => {
    let lock = locks.get(cwd);
    if (lock === undefined) locks.set(cwd, (lock = Semaphore.makeUnsafe(1)));
    return lock.withPermits(1)(effect);
  };
  const before = new Map<string, Before>();
  const turnDir = (threadId: string, turnId: string): string | null =>
    SAFE_ID.test(threadId) && SAFE_ID.test(turnId) ? join(storeRoot, threadId, turnId) : null;

  const openFolder = (f: TurnFolder) =>
    Effect.gen(function* () {
      const git = yield* harnessGit(f.root);
      const dir = f.cwd === f.root || f.cwd === git.realRoot ? git.realRoot : yield* git.cardDir(f.cwd);
      const out = yield* git.run(dir, ["rev-parse", "--path-format=absolute", "--git-path", "index", "--git-path", "objects"], { readOnly: true });
      const [index = "", alternate = ""] = out.trimEnd().split("\n");
      // Git reads the alternates variable as a list split on ":", quoted entries included.
      if (index === "" || alternate === "" || /[:"\n]/.test(alternate)) return yield* Effect.fail("unsupported-path" as const);
      return { git, dir, alternate, index } satisfies Folder;
    });

  const headOf = (f: Folder) =>
    f.git.run(f.dir, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { readOnly: true }).pipe(
      Effect.map((s) => s.trim()),
      Effect.flatMap((sha) => (FULL_SHA.test(sha) ? Effect.succeed(sha) : Effect.fail("no-head" as const))),
    );

  /** Our own git in the folder: the owner's attributes, our index, our objects. */
  const own = (f: Folder, store: string, name = "index") => (args: readonly string[], input?: string) =>
    f.git.run(f.dir, args, {
      owner: true,
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      maxBuffer: LIST_MAX_BYTES,
      indexFile: join(store, name),
      objects: { dir: join(store, "objects"), alternate: f.alternate },
      ...(input === undefined ? {} : { input }),
    });

  /** The folder as it is now: its tree id, and the files left out of it. The owner's files, index and repository are only read. */
  const snapshot = (f: Folder, store: string) =>
    Effect.gen(function* () {
      yield* io(() => mkdir(join(store, "objects"), { recursive: true, mode: 0o700 }));
      const indexFile = join(store, "index");
      const run = own(f, store);
      // The owner's index knows which files are unchanged, so only changed ones are read. The copy
      // keeps its time: git compares entries with it to tell a file edited in the same instant.
      const seeded = yield* io(async () => {
        try {
          if ((await readdir(dirname(f.index))).some((n) => n.startsWith("sharedindex."))) return false;
          const at = await stat(f.index);
          await copyFile(f.index, indexFile);
          await utimes(indexFile, at.atime, at.mtime);
          return true;
        } catch {
          return false;
        }
      });
      if (!seeded) {
        yield* io(() => rm(indexFile, { force: true }));
        yield* run(["read-tree", "HEAD"]);
      }
      // A merge in progress has no single tree: no checkpoint.
      if ((yield* run(["ls-files", "-u", "-z"])) !== "") return yield* Effect.fail("unmerged" as const);
      yield* run(["add", "-u", ...PATHS]);
      const others = splitZ(yield* run(["ls-files", "--others", "--exclude-standard", "-z", ...PATHS]));
      const untracked = others.filter((p) => !p.endsWith("/") && isInside(p));
      const left = new Set(others.filter((p) => p.endsWith("/") || !isInside(p)));
      const small = yield* io(async () => {
        const out: string[] = [];
        for (const path of untracked) {
          const s = out.length < UNTRACKED_MAX_FILES ? await lstatOrNull(join(f.dir, path)) : null;
          if (s !== null && (s.isSymbolicLink() || (s.isFile() && s.size <= UNTRACKED_MAX_BYTES))) out.push(path);
          else left.add(path);
        }
        return out;
      });
      if (small.length > 0) yield* run(["update-index", "--add", "-z", "--stdin"], `${small.join("\0")}\0`);
      const tree = (yield* run(["write-tree"])).trim();
      return FULL_SHA.test(tree) ? { tree, left } : yield* Effect.fail("no-tree" as const);
    });

  /** The ignored files, a folder that holds nothing else as `x/` (so `node_modules` is one entry). */
  const ignored = (f: Folder, store: string) =>
    Effect.map(own(f, store)(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", ...PATHS]), splitZ);

  /** The files that differ between two trees; `undoable` false for what git could not put back exactly. */
  const changesBetween = (f: Folder, store: string, from: string, to: string) =>
    Effect.gen(function* () {
      const run = own(f, store);
      const raw = splitZ(yield* run(["diff-tree", "-r", "-z", "--no-renames", "--raw", from, to]));
      const out: Change[] = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const [fromMode = "", toMode = "", , , code = ""] = raw[i]!.slice(1).split(" ");
        const path = raw[i + 1]!;
        out.push({
          path,
          status: code === "A" ? "added" : code === "D" ? "deleted" : "modified",
          undoable: isInside(path) && !path.includes("\ufffd") && fromMode !== SUBMODULE && toMode !== SUBMODULE,
        });
      }
      if (out.length === 0) return out;
      // Behind a filter (LFS) the tree may hold a pointer, not the file.
      const attrs = splitZ(yield* run(["check-attr", "-z", "--stdin", "filter"], `${out.map((c) => c.path).join("\0")}\0`));
      const filtered = new Set<string>();
      for (let i = 0; i + 2 < attrs.length; i += 3) if (!NO_FILTER.has(attrs[i + 2]!)) filtered.add(attrs[i]!);
      return filtered.size === 0 ? out : out.map((c) => (filtered.has(c.path) ? { ...c, undoable: false } : c));
    });

  const linesBetween = (f: Folder, store: string, from: string, to: string) =>
    Effect.map(own(f, store)(["diff-tree", "-r", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", "--numstat", from, to]), (out) => {
      const lines = new Map<string, { additions: number | null; deletions: number | null }>();
      const count = (s: string): number | null => (/^\d+$/.test(s) ? Number(s) : null);
      for (const row of splitZ(out)) {
        const [added = "", removed = "", ...path] = row.split("\t");
        lines.set(path.join("\t"), { additions: count(added), deletions: count(removed) });
      }
      return lines;
    });

  /** Drops the thread's old checkpoints: what is left takes disk, and nobody undoes last month's turn. */
  const prune = (threadId: string) =>
    io(async () => {
      const dir = join(storeRoot, threadId);
      const kept = await Promise.all(
        (await readdir(dir).catch(() => [] as string[])).map(async (name) => ({ path: join(dir, name), at: (await lstatOrNull(join(dir, name)))?.mtimeMs ?? 0 })),
      );
      kept.sort((a, b) => b.at - a.at);
      const turns = new Set<string>();
      const old = kept.filter((k) => turns.add(basename(k.path).slice(0, TURN_ID_CHARS)).size > KEEP_TURNS || Date.now() - k.at > KEEP_MS);
      await Promise.all(old.map((k) => rm(k.path, { recursive: true, force: true }).catch(() => undefined)));
    });

  const drop = (turnId: string, store: string | null) =>
    io(async () => {
      before.delete(turnId);
      if (store !== null) await rm(store, { recursive: true, force: true }).catch(() => undefined);
    });

  /**
   * Before the agent runs: the turn is in its folder from here to `end`. `keep` false registers it
   * without a checkpoint (a board run: the board has its own diff and its own ways back).
   */
  const begin = (p: { readonly threadId: string; readonly turnId: string; readonly folder: TurnFolder; readonly keep: boolean }): Effect.Effect<void> =>
    locked(
      p.folder.cwd,
      Effect.gen(function* () {
        const me: Active = { turnId: p.turnId, cwd: p.folder.cwd, shared: false };
        for (const other of active.values()) if (other.cwd === me.cwd) me.shared = other.shared = true;
        active.set(p.turnId, me);
        const store = turnDir(p.threadId, p.turnId);
        if (!p.keep || store === null) return;
        yield* Effect.gen(function* () {
          const at = Date.now();
          const folder = yield* openFolder(p.folder);
          const head = yield* headOf(folder);
          const { tree, left } = yield* snapshot(folder, store);
          const hidden = yield* ignored(folder, store).pipe(Effect.orElseSucceed(() => null));
          before.set(p.turnId, { folder, store, head, tree, left: hidden === null ? null : new Set([...left, ...hidden]), at });
        }).pipe(Effect.timeout(SNAPSHOT_TIMEOUT_MS), Effect.catch(() => drop(p.turnId, store)));
      }),
    ).pipe(Effect.catchDefect(() => log(`turn ${p.turnId} has no checkpoint`)));

  /**
   * After the agent stopped: what changed, or null (nothing did, or no checkpoint). `named`: the
   * files this turn's own edit calls named, relative to the folder. When another turn shared the
   * folder only those are listed, and there is no undo: their contents may be both turns' work.
   */
  const end = (p: { readonly turnId: string; readonly named: ReadonlySet<string> }): Effect.Effect<TurnChanges | null> =>
    Effect.suspend(() => {
      const start = before.get(p.turnId);
      const me = active.get(p.turnId);
      if (start === undefined || me === undefined) return Effect.succeed(null);
      const { folder, store } = start;
      return locked(
        me.cwd,
        Effect.gen(function* () {
          const { tree: after } = yield* snapshot(folder, store);
          const found = after === start.tree ? [] : yield* changesBetween(folder, store, start.tree, after);
          const all = yield* io(() => madeByTurn(folder.dir, found, start.left ?? new Set()));
          const whole = yield* io(() => nothingElseMoved(folder.dir, all, start));
          const mine = me.shared ? all.filter((c) => p.named.has(c.path)) : all;
          if (mine.length === 0) {
            yield* drop(p.turnId, store);
            return null;
          }
          const lines = yield* linesBetween(folder, store, start.tree, after);
          const committed = (yield* headOf(folder)) !== start.head;
          const undo = !me.shared && !committed && whole && all.length === found.length && all.every((c) => c.undoable);
          if (undo) {
            const meta: Meta = { cwd: me.cwd, head: start.head, before: start.tree, after };
            yield* io(() => writeFile(join(store, META), JSON.stringify(meta), { mode: 0o600 }));
            before.delete(p.turnId);
          } else yield* drop(p.turnId, store);
          const listed = mine.slice(0, TURN_CHANGES_MAX_FILES);
          return {
            type: "turn-changes",
            files: listed.map((c) => ({ path: c.path, status: c.status, ...(lines.get(c.path) ?? { additions: null, deletions: null }) })),
            ...(mine.length > listed.length ? { more: mine.length - listed.length } : {}),
            undo,
          } satisfies TurnChanges;
        }).pipe(Effect.timeout(SNAPSHOT_TIMEOUT_MS), Effect.catch(() => drop(p.turnId, store).pipe(Effect.as(null)))),
      );
    }).pipe(Effect.catchDefect(() => log(`turn ${p.turnId}: changes not read`).pipe(Effect.as(null))));

  /** The turn left its folder, however it ended. Always runs. */
  const leave = (threadId: string, turnId: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      active.delete(turnId);
      // Still here: its end was never read, so nothing can undo it.
      const unread = before.get(turnId);
      return (unread === undefined ? Effect.void : drop(turnId, unread.store)).pipe(Effect.andThen(prune(threadId)));
    });

  /**
   * Puts the turn's files back as they were before it; how many. Refuses, with nothing changed,
   * unless every one of them is still exactly as the turn left it. `check`: only whether it would.
   */
  const undo = (p: { readonly threadId: string; readonly turnId: string; readonly folder: TurnFolder; readonly check?: boolean }): Effect.Effect<number, TurnUndoRefused> =>
    locked(
      p.folder.cwd,
      Effect.gen(function* () {
        const store = turnDir(p.threadId, p.turnId);
        if (store === null) return yield* Effect.fail(refused("gone"));
        const meta = yield* io(async () => {
          try {
            return JSON.parse(await readFile(join(store, META), "utf8")) as Meta;
          } catch {
            return null;
          }
        });
        if (meta === null) return yield* Effect.fail(refused("gone"));
        if ([...active.values()].some((a) => a.cwd === p.folder.cwd)) return yield* Effect.fail(refused("busy"));
        const failed = () => refused("failed");
        const folder = yield* openFolder(p.folder).pipe(Effect.mapError(failed));
        if (meta.cwd !== p.folder.cwd) return yield* Effect.fail(refused("gone"));
        if ((yield* headOf(folder).pipe(Effect.mapError(failed))) !== meta.head) return yield* Effect.fail(refused("moved"));

        const { tree: now } = yield* snapshot(folder, store).pipe(Effect.mapError(failed));
        const changed = yield* changesBetween(folder, store, meta.before, meta.after).pipe(Effect.mapError(() => refused("gone")));
        const paths = new Set(changed.map((c) => c.path));
        const since = (yield* changesBetween(folder, store, meta.after, now).pipe(Effect.mapError(failed))).find((c) => paths.has(c.path));
        if (since !== undefined) return yield* Effect.fail(refused("changed", since.path));
        if (changed.length === 0 || !changed.every((c) => c.undoable)) return yield* Effect.fail(failed());

        // A file the turn deleted and someone made again since: too large or ignored, `now` does not hold it.
        for (const c of changed) {
          if (c.status !== "deleted") continue;
          const s = yield* io(() => lstatOrNull(join(folder.dir, c.path)));
          if (s !== null && !s.isDirectory()) return yield* Effect.fail(refused("changed", c.path));
        }

        const added = new Set(changed.filter((c) => c.status === "added").map((c) => c.path));
        const back = changed.filter((c) => c.status !== "added").map((c) => c.path);
        const blocked = yield* io(() => blockedPath(folder.dir, [...added, ...back], added));
        if (blocked !== null) return yield* Effect.fail(refused("changed", blocked));

        if (p.check === true) return changed.length;
        // The old contents come first, into a scratch index: missing objects refuse before a file moves.
        const run = own(folder, store, "undo-index");
        yield* run(["read-tree", meta.before]).pipe(Effect.mapError(() => refused("gone")));
        yield* io(() => removeAdded(folder.dir, [...added]));
        if (back.length > 0) yield* run(["checkout-index", "-f", "-z", "--stdin"], `${back.join("\0")}\0`).pipe(Effect.mapError(failed));
        yield* drop(p.turnId, store);
        return changed.length;
      }),
    ).pipe(Effect.catchDefect(() => log(`turn ${p.turnId} not undone`).pipe(Effect.andThen(Effect.fail(refused("failed"))))));

  /** A deleted thread's checkpoints go with it. */
  const forget = (threadId: string): Effect.Effect<void> =>
    SAFE_ID.test(threadId) ? io(() => rm(join(storeRoot, threadId), { recursive: true, force: true }).catch(() => undefined)) : Effect.void;

  return { begin, end, leave, undo, forget };
};

/**
 * The changes without the files that only entered or left the tree: "added" though it was there
 * before the turn, "deleted" though it is still there.
 */
const madeByTurn = async (dir: string, changes: readonly Change[], left: ReadonlySet<string>): Promise<Change[]> => {
  const wasThere = (path: string): boolean => {
    if (left.has(path)) return true;
    for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) if (left.has(path.slice(0, at + 1))) return true;
    return false;
  };
  const out: Change[] = [];
  for (const c of changes) {
    if (c.status === "added" && wasThere(c.path)) continue;
    if (c.status === "deleted") {
      const s = await lstatOrNull(join(dir, c.path));
      if (s !== null && !s.isDirectory()) continue;
    }
    out.push(c);
  }
  return out;
};

/**
 * False when a file outside the trees may have been moved or removed by the turn: undo could not put
 * it back, and would remove the only copy where it went (`mv .env env.txt`). One is gone, or an
 * "added" file is older than the turn.
 */
const nothingElseMoved = async (dir: string, changes: readonly Change[], start: Pick<Before, "left" | "at">): Promise<boolean> => {
  if (start.left === null) return false;
  for (const c of changes) {
    if (c.status !== "added") continue;
    const s = await lstatOrNull(join(dir, c.path));
    // 0: a filesystem that keeps no creation time.
    if (s !== null && s.birthtimeMs !== 0 && s.birthtimeMs < start.at) return false;
  }
  const left = [...start.left];
  for (let i = 0; i < left.length; i += 256) {
    const there = await Promise.all(left.slice(i, i + 256).map((p) => lstatOrNull(join(dir, p.replace(/\/$/, "")))));
    if (there.includes(null)) return false;
  }
  return true;
};

/**
 * The first of `paths` that cannot be written or removed in place: a parent that is not a real
 * folder (a link would lead outside), or a folder where the file should be. A parent the turn itself
 * added as a file goes before anything is written, so it does not block.
 */
const blockedPath = async (dir: string, paths: readonly string[], added: ReadonlySet<string>): Promise<string | null> => {
  const folders = new Map<string, boolean>();
  for (const path of paths) {
    const segments = path.split("/");
    for (let n = 1; n < segments.length; n += 1) {
      const parent = segments.slice(0, n).join("/");
      let ok = folders.get(parent);
      if (ok === undefined) {
        const s = await lstatOrNull(join(dir, parent));
        ok = s === null || s.isDirectory() || added.has(parent);
        folders.set(parent, ok);
      }
      if (!ok) return path;
    }
    const s = await lstatOrNull(join(dir, path));
    if (s?.isDirectory() === true && !(await onlyHolds(join(dir, path), path, added))) return path;
  }
  return null;
};

/** The folder holds nothing but files the turn added, so removing those empties it. */
const onlyHolds = async (full: string, path: string, added: ReadonlySet<string>): Promise<boolean> => {
  for (const entry of await readdir(full, { withFileTypes: true })) {
    const at = `${path}/${entry.name}`;
    if (entry.isDirectory() ? !(await onlyHolds(join(full, entry.name), at, added)) : !added.has(at)) return false;
  }
  return true;
};

/** Removes the files the turn added, and the folders that leaves empty. */
const removeAdded = async (dir: string, added: readonly string[]): Promise<void> => {
  for (const path of added) await unlink(join(dir, path));
  for (const path of added) {
    for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
      try {
        await rmdir(join(dir, parent));
      } catch {
        break;
      }
    }
  }
};

export type Checkpoints = ReturnType<typeof makeCheckpoints>;
