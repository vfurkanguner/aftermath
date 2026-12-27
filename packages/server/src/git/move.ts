import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { BRANCH_PREFIX, isMoveBranch, type MoveRefusal } from "@aftermath/contracts";
import { Effect } from "effect";
import { gitBaseEnv } from "./env.js";
import { resolveGitBinaryWithin } from "./binary.js";
import { execFile } from "node:child_process";
import { ensureExcluded, harnessGit, reattach, removeWorktree, repoFacts } from "./worktree.js";
import { cardWorktreePath, legacyCardWorktreesDir } from "./worktree-location.js";

/*
 * Thread move (spec 2026-12-07-thread-move-design §Git), through `harnessGit`: hooks, filters and
 * every transport stay off. What this adds to the worktree module's allowed operations:
 * - source, in a card or worktree chat's own worktree on `aftermath/<slug>`: a temporary index
 *   (`GIT_INDEX_FILE` in the move's staging) for `read-tree HEAD` / `add -A` / `write-tree`,
 *   `commit-tree` (the WIP commit), `update-ref` of `refs/aftermath/move/<moveId>` (deleted right
 *   after) and `bundle create`; the worktree's HEAD, index and files are never touched;
 * - target, in the project root: `bundle verify`, `bundle unbundle` (objects only, no ref), an
 *   `update-ref` of `refs/heads/aftermath/<slug>` (create, or fast-forward only), the re-attach
 *   `worktree add`, and in the new worktree `restore --source=<wip> --worktree -- .`;
 * - to an Aftermath Cloud host: the target first says which commits it has (`repoTips`), and the
 *   bundle holds everything after those (the whole history when it has none), so the target can make
 *   the project itself (`makeRepo`: `init`, `bundle unbundle`, `update-ref`, `reset --hard`). A thread
 *   that works in the project's own folder is captured there, read-only, and gets a branch of its own.
 */

const LONG_MS = 30 * 60_000;
const MOVE_REF_PREFIX = "refs/aftermath/move/";
const WIP_MESSAGE = "aftermath: uncommitted work carried by a thread move";
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH_REF = (slug: string) => `refs/heads/${BRANCH_PREFIX}${slug}`;

export class MoveGitRefused {
  readonly _tag = "MoveGitRefused";
  constructor(readonly reason: MoveRefusal) {}
}

const refuse = (reason: MoveRefusal) => Effect.fail(new MoveGitRefused(reason));
const gitFailed = () => new MoveGitRefused("failed");

/** An `origin` without the user name or password it may hold (`https://token@host/…`). */
export const withoutCredentials = (url: string): string => url.replace(/^(https?:\/\/)[^/@]*@/i, "$1");

/** The most commits a target names as what it has. */
const TIPS_MAX = 500;
/** Every branch tip here, newest first: what a bundle sent here can leave out. */
export const repoTips = (root: string): Effect.Effect<string[]> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(root);
    const out = yield* git.run(git.realRoot, ["for-each-ref", "--sort=-committerdate", `--count=${TIPS_MAX}`, "--format=%(objectname)", "refs/heads", "refs/remotes"], { readOnly: true });
    return [...new Set(out.split("\n").map((l) => l.trim()).filter((l) => FULL_SHA.test(l)))];
  }).pipe(Effect.orElseSucceed(() => []));

export interface Captured {
  /** The project folder's own branch and commit; only with `tips`. */
  readonly head?: { readonly branch: string; readonly sha: string };
  readonly baseSha: string;
  readonly tipSha: string;
  readonly wipSha: string | null;
  /** The bundle file, or null when nothing is past the base (no commit, no WIP). */
  readonly bundleFile: string | null;
}

/** The repository's root commits (sorted) and its `origin` URL: how the target finds its checkout. */
export const repoIdentity = (root: string): Effect.Effect<{ readonly rootCommits: string[]; readonly originUrl: string | null }, MoveGitRefused> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(root).pipe(Effect.mapError(gitFailed));
    const roots = yield* git.run(git.realRoot, ["rev-list", "--max-parents=0", "HEAD"], { readOnly: true }).pipe(Effect.mapError(gitFailed));
    const origin = yield* git.test(git.realRoot, ["config", "--get", "remote.origin.url"]).pipe(Effect.orElseSucceed(() => ({ ok: false, stdout: "" })));
    return {
      rootCommits: roots
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => FULL_SHA.test(l))
        .sort(),
      originUrl: origin.ok && origin.stdout.trim() !== "" ? withoutCredentials(origin.stdout.trim()) : null,
    };
  });

/**
 * Source: the worktree's branch, commits past the base and uncommitted work (staged, unstaged,
 * untracked, deleted; ignored files never) into `<staging>/repo.bundle`.
 */
export const captureWorktree = (p: {
  readonly root: string;
  readonly worktreePath: string;
  readonly slug: string;
  readonly storedBaseSha: string | null;
  readonly staging: string;
  readonly moveId: string;
  /** The thread works in the project's own folder (`worktreePath` is `root`): its files, on a branch only the target makes. */
  readonly fromRoot?: boolean;
  /** What the target has (`repoTips`): the bundle holds all the rest, the project's own commit too. */
  readonly tips?: ReadonlyArray<string>;
}): Effect.Effect<Captured, MoveGitRefused> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(p.root).pipe(Effect.mapError(gitFailed));
    const fromRoot = p.fromRoot === true;
    const dir = fromRoot ? git.realRoot : yield* git.cardDir(p.worktreePath).pipe(Effect.mapError(() => new MoveGitRefused("unsupported-repo")));
    const head = fromRoot ? BRANCH_REF(p.slug) : (yield* git.run(dir, ["symbolic-ref", "-q", "HEAD"], { readOnly: true }).pipe(Effect.mapError(() => new MoveGitRefused("unsupported-repo")))).trim();
    if (head !== BRANCH_REF(p.slug)) return yield* refuse("unsupported-repo");
    if (existsSync(join(dir, ".gitmodules"))) return yield* refuse("unsupported-repo");
    const untracked = yield* git.records(dir, ["ls-files", "--others", "--exclude-standard", "-z"]).pipe(Effect.mapError(gitFailed));
    if (untracked.some((path) => path.endsWith("/"))) return yield* refuse("unsupported-repo");
    const sha = (rev: string) =>
      git.run(dir, ["rev-parse", "--verify", "-q", rev], { readOnly: true }).pipe(
        Effect.map((s) => s.trim()),
        Effect.mapError(gitFailed),
      );
    const tipSha = yield* sha("HEAD^{commit}");
    const isAncestor = (a: string, b: string) => git.test(dir, ["merge-base", "--is-ancestor", a, b]).pipe(Effect.map((r) => r.ok), Effect.orElseSucceed(() => false));
    let baseSha: string | null = fromRoot ? tipSha : null;
    if (baseSha === null && p.storedBaseSha !== null && FULL_SHA.test(p.storedBaseSha) && (yield* isAncestor(p.storedBaseSha, tipSha))) baseSha = p.storedBaseSha;
    if (baseSha === null) {
      const rootHead = yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { readOnly: true }).pipe(Effect.map((s) => s.trim()), Effect.mapError(gitFailed));
      const mb = yield* git.test(dir, ["merge-base", tipSha, rootHead]).pipe(Effect.mapError(gitFailed));
      if (!mb.ok || !FULL_SHA.test(mb.stdout.trim())) return yield* refuse("unsupported-repo");
      baseSha = mb.stdout.trim();
    }
    // The WIP: the worktree as `git add -A` would stage it, in an index of our own.
    const indexFile = join(p.staging, "wip-index");
    yield* Effect.promise(() => rm(indexFile, { force: true }));
    yield* git.run(dir, ["read-tree", "HEAD"], { indexFile }).pipe(Effect.mapError(gitFailed));
    yield* git.run(dir, ["add", "-A"], { indexFile, timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
    const tree = (yield* git.run(dir, ["write-tree"], { indexFile }).pipe(Effect.mapError(gitFailed))).trim();
    yield* Effect.promise(() => rm(indexFile, { force: true }));
    const headTree = yield* sha("HEAD^{tree}");
    let wipSha: string | null = null;
    if (tree !== headTree) {
      wipSha = (yield* git.run(dir, [...git.identity, "commit-tree", tree, "-p", tipSha, "-F", "-"], { input: WIP_MESSAGE }).pipe(Effect.mapError(gitFailed))).trim();
      if (!FULL_SHA.test(wipSha)) return yield* refuse("failed");
    }
    if (p.tips !== undefined) return yield* captureSince(git, dir, { baseSha, tipSha, wipSha, tips: p.tips, staging: p.staging, moveId: p.moveId });
    if (tipSha === baseSha && wipSha === null) return { baseSha, tipSha, wipSha, bundleFile: null };
    const moveRef = `${MOVE_REF_PREFIX}${p.moveId}`;
    const bundleFile = join(p.staging, "repo.bundle");
    const refs = [...(tipSha !== baseSha ? [BRANCH_REF(p.slug)] : []), ...(wipSha !== null ? [moveRef] : [])];
    if (wipSha !== null) yield* git.run(dir, ["update-ref", moveRef, wipSha]).pipe(Effect.mapError(gitFailed));
    const created = yield* git
      .run(dir, ["bundle", "create", "-q", bundleFile, ...refs, `^${baseSha}`], { timeoutMs: LONG_MS })
      .pipe(Effect.mapError(gitFailed), Effect.exit);
    if (wipSha !== null) yield* git.run(dir, ["update-ref", "-d", moveRef]).pipe(Effect.ignore);
    if (created._tag === "Failure") return yield* refuse("failed");
    return { baseSha, tipSha, wipSha, bundleFile };
  });

/** The bundle for a target that said what it has: every commit after that. */
const captureSince = (
  git: Effect.Success<ReturnType<typeof harnessGit>>,
  dir: string,
  p: { readonly baseSha: string; readonly tipSha: string; readonly wipSha: string | null; readonly tips: ReadonlyArray<string>; readonly staging: string; readonly moveId: string },
): Effect.Effect<Captured, MoveGitRefused> =>
  Effect.gen(function* () {
    const lines = (out: string) => out.split("\n").map((l) => l.trim()).filter((l) => FULL_SHA.test(l));
    const headSha = (yield* git.run(git.realRoot, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { readOnly: true }).pipe(Effect.mapError(gitFailed))).trim();
    const onBranch = yield* git.test(git.realRoot, ["symbolic-ref", "-q", "--short", "HEAD"]).pipe(Effect.mapError(gitFailed));
    const branch = onBranch.ok && isMoveBranch(onBranch.stdout.trim()) ? onBranch.stdout.trim() : "main";
    const captured = { baseSha: p.baseSha, tipSha: p.tipSha, wipSha: p.wipSha, head: { branch, sha: headSha } };
    // Only what both have: a commit this checkout never saw says nothing here.
    const asked = p.tips.filter((t) => FULL_SHA.test(t)).slice(0, TIPS_MAX);
    const have = asked.length === 0 ? [] : lines(yield* git.run(dir, ["rev-list", "--ignore-missing", "--no-walk", ...asked], { readOnly: true }).pipe(Effect.mapError(gitFailed)));
    const ref = (kind: string) => `${MOVE_REF_PREFIX}${p.moveId}-${kind}`;
    const refs: Array<readonly [string, string]> = [];
    for (const [name, sha] of [[ref("head"), headSha], [ref("tip"), p.tipSha], [ref("wip"), p.wipSha]] as const) {
      if (sha === null) continue;
      const missing = yield* git.run(dir, ["rev-list", "-n", "1", sha, ...have.map((h) => `^${h}`)], { readOnly: true }).pipe(Effect.mapError(gitFailed));
      if (lines(missing).length > 0) refs.push([name, sha]);
    }
    if (refs.length === 0) return { ...captured, bundleFile: null };
    // A shallow clone's oldest commits name parents it does not have: sent without them, the project
    // made there would be broken.
    const cut = yield* Effect.flatMap(repoFacts(git.realRoot), ({ commonDir }) => Effect.promise(() => readFile(join(commonDir, "shallow"), "utf8").catch(() => ""))).pipe(Effect.mapError(gitFailed));
    if (cut !== "") {
      const oldest = lines(yield* git.run(dir, ["rev-list", "--max-parents=0", ...refs.map(([, sha]) => sha), ...have.map((h) => `^${h}`)], { readOnly: true }).pipe(Effect.mapError(gitFailed)));
      if (oldest.some((sha) => cut.includes(sha))) return yield* refuse("shallow-repo");
    }
    const bundleFile = join(p.staging, "repo.bundle");
    const dropRefs = Effect.forEach(refs, ([name]) => git.run(dir, ["update-ref", "-d", name]).pipe(Effect.ignore), { discard: true });
    yield* Effect.gen(function* () {
      for (const [name, sha] of refs) yield* git.run(dir, ["update-ref", name, sha]);
      yield* git.run(dir, ["bundle", "create", "-q", bundleFile, ...refs.map(([name]) => name), ...have.map((h) => `^${h}`)], { timeoutMs: LONG_MS });
    }).pipe(Effect.mapError(gitFailed), Effect.ensuring(dropRefs));
    return { ...captured, bundleFile };
  });

export interface Applied {
  /** The new worktree (absolute, real path). */
  readonly path: string;
  readonly branch: string;
  /** The branch's tip before the move, or null when the move created the branch. */
  readonly previousTip: string | null;
}

/**
 * Target: checks the bundle against this checkout, writes the branch, adds the worktree and puts
 * the uncommitted work back unstaged. A refusal changes nothing; a failure after the worktree
 * exists rolls it back (`rollbackApply`).
 */
export const applyBundle = (p: {
  readonly root: string;
  readonly slug: string;
  readonly baseSha: string;
  readonly tipSha: string;
  readonly wipSha: string | null;
  readonly bundleFile: string | null;
}): Effect.Effect<Applied, MoveGitRefused> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(p.root).pipe(Effect.mapError(gitFailed));
    const root = git.realRoot;
    const branchRef = BRANCH_REF(p.slug);
    const branch = `${BRANCH_PREFIX}${p.slug}`;
    const path = cardWorktreePath(root, p.slug);
    if (existsSync(path) || existsSync(join(legacyCardWorktreesDir(root), p.slug))) return yield* refuse("slug-taken");
    const has = (rev: string) => git.test(root, ["cat-file", "-e", rev]).pipe(Effect.map((r) => r.ok), Effect.orElseSucceed(() => false));
    // The base first: a checkout without it gets the one refusal the owner can act on (pull).
    const hasBase = yield* has(`${p.baseSha}^{commit}`);
    if (!hasBase && p.bundleFile === null) return yield* refuse("missing-base");
    if (p.bundleFile !== null) {
      const verified = yield* git.exec(root, ["bundle", "verify", "-q", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      if (verified.code !== 0) return yield* refuse(hasBase ? "refused" : "missing-base");
      const listed = yield* git.run(root, ["bundle", "unbundle", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      const shas = new Set(listed.split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((s) => FULL_SHA.test(s)));
      if (!hasBase && !(yield* has(`${p.baseSha}^{commit}`))) return yield* refuse("missing-base");
      if (p.tipSha !== p.baseSha && !shas.has(p.tipSha) && !(yield* has(`${p.tipSha}^{commit}`))) return yield* refuse("refused");
      if (p.wipSha !== null && !shas.has(p.wipSha)) return yield* refuse("refused");
    }
    if (!(yield* has(`${p.tipSha}^{commit}`))) return yield* refuse(p.bundleFile === null ? "missing-base" : "refused");
    const existing = yield* git.test(root, ["rev-parse", "--verify", "-q", `${branchRef}^{commit}`]).pipe(Effect.mapError(gitFailed));
    let previousTip: string | null = null;
    if (existing.ok) {
      previousTip = existing.stdout.trim();
      if (previousTip !== p.tipSha) {
        const ff = yield* git.test(root, ["merge-base", "--is-ancestor", previousTip, p.tipSha]).pipe(Effect.mapError(gitFailed));
        if (!ff.ok) return yield* refuse("branch-conflict");
        // Never moves a branch another worktree has checked out.
        const lists = yield* git.run(root, ["worktree", "list", "--porcelain"], { readOnly: true }).pipe(Effect.mapError(gitFailed));
        if (lists.split("\n").some((l) => l.trim() === `branch ${branchRef}`)) return yield* refuse("slug-taken");
        yield* git.run(root, ["update-ref", branchRef, p.tipSha, previousTip]).pipe(Effect.mapError(gitFailed));
      }
    } else {
      yield* git.run(root, ["update-ref", branchRef, p.tipSha, ""]).pipe(Effect.mapError(gitFailed));
    }
    const facts = yield* repoFacts(root).pipe(Effect.mapError(gitFailed));
    yield* ensureExcluded(facts.commonDir).pipe(Effect.mapError(gitFailed));
    const added = yield* reattach(root, path, branch).pipe(Effect.exit);
    if (added._tag === "Failure") {
      yield* undoBranch(root, branchRef, previousTip, p.tipSha);
      return yield* refuse("failed");
    }
    const applied: Applied = { path: added.value.path, branch, previousTip };
    if (p.wipSha !== null) {
      const restored = yield* git.run(applied.path, ["restore", `--source=${p.wipSha}`, "--worktree", "--", "."], { timeoutMs: LONG_MS }).pipe(Effect.exit);
      if (restored._tag === "Failure") {
        yield* rollbackApply(root, applied, p.tipSha);
        return yield* refuse("failed");
      }
    }
    return applied;
  });

const undoBranch = (root: string, branchRef: string, previousTip: string | null, tipSha: string) =>
  Effect.gen(function* () {
    const git = yield* harnessGit(root);
    if (previousTip === null) yield* git.run(git.realRoot, ["update-ref", "-d", branchRef, tipSha]);
    else if (previousTip !== tipSha) yield* git.run(git.realRoot, ["update-ref", branchRef, previousTip, tipSha]);
  }).pipe(Effect.ignore);

/** Target: undoes `applyBundle` (the worktree goes; the branch goes too when the move made it, else returns to its old tip). */
export const rollbackApply = (root: string, applied: Applied, tipSha: string): Effect.Effect<void> =>
  Effect.gen(function* () {
    yield* removeWorktree(root, applied.path, applied.branch, { force: true, deleteBranch: false }).pipe(Effect.ignore);
    yield* undoBranch(root, `refs/heads/${applied.branch}`, applied.previousTip, tipSha);
  });

/** The most folders tried for a project's name (`atlas-web`, `atlas-web-2` …). */
const FOLDER_TRIES = 50;
/** A folder name from a project's name: never a path, a dot folder or an option. */
export const folderName = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 80) || "project";

/**
 * Target (an Aftermath Cloud host without the project): a new repository in `parent` from the whole
 * history in `bundleFile`, on the source's branch at its commit. Its folder goes again when a step
 * fails. The folder's real path.
 */
export const makeRepo = (p: {
  readonly parent: string;
  readonly name: string;
  readonly head: { readonly branch: string; readonly sha: string };
  readonly originUrl: string | null;
  readonly bundleFile: string;
}): Effect.Effect<string, MoveGitRefused> =>
  Effect.gen(function* () {
    if (!isMoveBranch(p.head.branch) || !FULL_SHA.test(p.head.sha)) return yield* refuse("refused");
    const base = folderName(p.name);
    // Claimed by a mkdir that fails on an existing folder: the cleanup only ever removes our own.
    const root = yield* Effect.promise(async () => {
      for (let n = 1; n <= FOLDER_TRIES; n += 1) {
        const path = join(p.parent, n === 1 ? base : `${base}-${n}`);
        try {
          await mkdir(path);
          return await realpath(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
        }
      }
      return null;
    });
    if (root === null) return yield* refuse("failed");
    return yield* Effect.gen(function* () {
      yield* initRepo(root, p.head.branch);
      const git = yield* harnessGit(root).pipe(Effect.mapError(gitFailed));
      const verified = yield* git.exec(git.realRoot, ["bundle", "verify", "-q", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      if (verified.code !== 0) return yield* refuse("refused");
      yield* git.run(git.realRoot, ["bundle", "unbundle", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      yield* git.run(git.realRoot, ["update-ref", `refs/heads/${p.head.branch}`, p.head.sha, ""]).pipe(Effect.mapError(() => new MoveGitRefused("refused")));
      if (p.originUrl !== null && ORIGIN_URL.test(p.originUrl)) {
        yield* git.run(git.realRoot, ["config", "remote.origin.url", withoutCredentials(p.originUrl)]).pipe(Effect.mapError(gitFailed));
        yield* git.run(git.realRoot, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]).pipe(Effect.mapError(gitFailed));
      }
      yield* git.run(git.realRoot, ["reset", "--hard", "-q"], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      return root;
    }).pipe(Effect.onError(() => Effect.promise(() => rm(root, { recursive: true, force: true }).catch(() => undefined))));
  });

/** An `origin` worth keeping on another machine: over the network, never a local path or a helper (`ext::`). */
const ORIGIN_URL = /^(?:https?:\/\/|ssh:\/\/|git@)[^\s]{1,2000}$/;

const initRepo = (root: string, branch: string): Effect.Effect<void, MoveGitRefused> =>
  Effect.tryPromise({
    try: async () => {
      const git = await resolveGitBinaryWithin(INIT_TIMEOUT_MS);
      if (git === null) throw new Error("no git");
      // No template: no sample hook, nothing from the machine's own template folder.
      await new Promise<void>((resolve, reject) => {
        execFile(git, ["init", "-q", "--template=", `--initial-branch=${branch}`, "--", root], { env: gitBaseEnv(), timeout: INIT_TIMEOUT_MS }, (error) => (error === null ? resolve() : reject(error)));
      });
    },
    catch: gitFailed,
  });
const INIT_TIMEOUT_MS = 30_000;
