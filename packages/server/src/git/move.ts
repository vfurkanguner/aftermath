import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BRANCH_PREFIX, type MoveRefusal } from "@aftermath/contracts";
import { Effect } from "effect";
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
 *   `worktree add`, and in the new worktree `restore --source=<wip> --worktree -- .`.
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

export interface Captured {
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
      originUrl: origin.ok && origin.stdout.trim() !== "" ? origin.stdout.trim() : null,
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
}): Effect.Effect<Captured, MoveGitRefused> =>
  Effect.gen(function* () {
    const git = yield* harnessGit(p.root).pipe(Effect.mapError(gitFailed));
    const dir = yield* git.cardDir(p.worktreePath).pipe(Effect.mapError(() => new MoveGitRefused("unsupported-repo")));
    const head = (yield* git.run(dir, ["symbolic-ref", "-q", "HEAD"], { readOnly: true }).pipe(Effect.mapError(() => new MoveGitRefused("unsupported-repo")))).trim();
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
    let baseSha: string | null = null;
    if (p.storedBaseSha !== null && FULL_SHA.test(p.storedBaseSha) && (yield* isAncestor(p.storedBaseSha, tipSha))) baseSha = p.storedBaseSha;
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
    if (!(yield* has(`${p.baseSha}^{commit}`))) return yield* refuse("missing-base");
    if (p.bundleFile !== null) {
      const verified = yield* git.exec(root, ["bundle", "verify", "-q", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      if (verified.code !== 0) return yield* refuse("refused");
      const listed = yield* git.run(root, ["bundle", "unbundle", p.bundleFile], { timeoutMs: LONG_MS }).pipe(Effect.mapError(gitFailed));
      const shas = new Set(listed.split("\n").map((l) => l.trim().split(/\s+/)[0] ?? "").filter((s) => FULL_SHA.test(s)));
      if (p.tipSha !== p.baseSha && !shas.has(p.tipSha)) return yield* refuse("refused");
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
