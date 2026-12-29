import { lstat, readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { SCM_CONFLICT_SIDE_MAX, type ScmEntry, type ScmOperation, ScmRefused } from "@aftermath/contracts";
import { Effect } from "effect";
import { gitBaseEnv } from "../env.js";
import { type RemoteRunError, runRemoteGit } from "../remote.js";
import { readHeads } from "../sync.js";
import * as Scm from "./scm-service.js";

/*
 * The Git page's merge screen and "Pull and push": what is in progress, how far each conflicted
 * file is, the pull that puts the owner's commits on top of the remote's (a rebase, stopped at the
 * first conflict), and finishing or cancelling what stopped. The caller holds `withGit` around
 * every write. Nothing here talks to a remote: the fetch and the push are the caller's own steps,
 * and the push is never forced.
 */

const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const START_MARKER = /^<{7}(?: |$)/gm;

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** The files git keeps while something is in progress, in the order they are tried (a rebase first: it can hold a merge). */
const STATE_FILES = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "MERGE_MSG"] as const;

const statePaths = (repo: Scm.ScmRepo) =>
  Scm.scmRead(repo, ["rev-parse", ...STATE_FILES.flatMap((f) => ["--git-path", f])]).pipe(
    Effect.map((out) => out.split("\n").map((p) => (isAbsolute(p) ? p : join(repo.dir, p)))),
    Effect.mapError(Scm.scmToRefused(repo, "git could not read the repository")),
  );

export type InProgress = { readonly operation: ScmOperation; readonly rebaseDir: string | null; readonly messagePath: string };

/** The merge, rebase, cherry-pick or revert in progress, or null. One git call. */
export const inProgress = (repo: Scm.ScmRepo): Effect.Effect<InProgress | null, ScmRefused> =>
  Effect.gen(function* () {
    const paths = yield* statePaths(repo);
    const at = (i: number) => paths[i] ?? "";
    const there = yield* Effect.promise(() => Promise.all(STATE_FILES.map((_, i) => exists(at(i)))));
    const messagePath = at(5);
    // `git am` keeps its state in rebase-apply too: not a rebase, and not ours to finish.
    if (there[0]) return { operation: "rebase", rebaseDir: at(0), messagePath } as const;
    if (there[1] && !(yield* Effect.promise(() => exists(join(at(1), "applying"))))) return { operation: "rebase", rebaseDir: at(1), messagePath } as const;
    if (there[2]) return { operation: "merge", rebaseDir: null, messagePath } as const;
    if (there[3]) return { operation: "cherry-pick", rebaseDir: null, messagePath } as const;
    if (there[4]) return { operation: "revert", rebaseDir: null, messagePath } as const;
    return null;
  });

/** `Merge branch 'feature/login' into main` → `feature/login` (pure); null for any other message. */
export const mergedName = (subject: string): string | null =>
  /^Merge (?:remote-tracking )?(?:branch|tag|commit) '([^']+)'/.exec(subject)?.[1] ?? null;

/** The files git listed as conflicted in MERGE_MSG (pure): the ones since resolved read as done. */
export const listedConflicts = (message: string): string[] => {
  const lines = message.split("\n");
  const from = lines.findIndex((l) => /^# Conflicts:$/.test(l.trim()));
  if (from < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(from + 1)) {
    const m = /^#\t(.+)$/.exec(l);
    if (m === null) break;
    out.push(m[1] ?? "");
  }
  return out;
};

const text = (path: string) => readFile(path, "utf8").catch(() => "");

/**
 * How many conflicts a file still has: its marker regions; 0 once they were all edited out; 1 when
 * the file as a whole is the question (deleted on one side, binary, a link, too large).
 */
const conflictsIn = (repo: Scm.ScmRepo, entry: ScmEntry) =>
  Effect.gen(function* () {
    const whole = 1;
    if (!((entry.x === "U" && entry.y === "U") || (entry.x === "A" && entry.y === "A"))) return whole;
    const full = join(repo.dir, entry.path);
    const file = yield* Effect.promise(() => lstat(full).catch(() => null));
    if (file === null || !file.isFile() || file.size > SCM_CONFLICT_SIDE_MAX) return whole;
    const now = yield* Effect.promise(() => text(full));
    if (now.includes("\0")) return whole;
    const regions = now.match(START_MARKER)?.length ?? 0;
    if (regions > 0) return regions;
    // No markers: edited out, unless git never wrote any (it then left our side as it was).
    const ours = yield* Scm.scmRead(repo, ["cat-file", "blob", `:2:${entry.path}`], { maxBuffer: SCM_CONFLICT_SIDE_MAX }).pipe(Effect.catch(() => Effect.succeed(now)));
    return ours === now ? whole : 0;
  });

/** `ScmConflicts`: `Scm.conflictState` with each file's count, the files already done and the other side's name. */
export const conflictScreen = (repo: Scm.ScmRepo, entries: ReadonlyArray<ScmEntry>) =>
  Effect.gen(function* () {
    const base = yield* Scm.conflictState(repo, entries);
    const now = yield* inProgress(repo);
    const unmerged = entries.filter((e) => e.kind === "unmerged");
    const counts = yield* Effect.forEach(unmerged, (e) => conflictsIn(repo, e), { concurrency: 4 });
    const message = now === null ? "" : yield* Effect.promise(() => text(now.messagePath));
    const open = new Set(unmerged.map((e) => e.path));
    let theirs = now?.operation === "merge" ? mergedName(message.split("\n")[0] ?? "") : null;
    let branch = base.branch;
    if (now?.rebaseDir != null) {
      const dir = now.rebaseDir;
      const [head, onto] = yield* Effect.promise(() => Promise.all([text(join(dir, "head-name")), text(join(dir, "onto"))]));
      if (head.trim().startsWith("refs/heads/")) branch = head.trim().slice("refs/heads/".length);
      if (FULL_SHA.test(onto.trim())) {
        const names = yield* Scm.scmReadValue(repo, ["for-each-ref", "--points-at", onto.trim(), "--format=%(refname:short)", "refs/remotes/", "refs/heads/"]);
        theirs = names.split("\n").find((n) => n !== "" && n !== branch && n.includes("/") && !n.endsWith("/HEAD")) ?? onto.trim().slice(0, 7);
      }
    }
    return {
      ...base,
      operation: now?.operation ?? null,
      branch,
      files: base.files.map((f, i) => ({ ...f, conflicts: counts[i] ?? 1 })),
      done: listedConflicts(message).filter((p) => !open.has(p)),
      ...(theirs === null ? {} : { theirs }),
    };
  });

const editorOff = (): NodeJS.ProcessEnv => ({ ...gitBaseEnv(), GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" });

/** A step that makes commits: the owner's hooks as for a commit, and no editor ever opens. */
const committing = (repo: Scm.ScmRepo, args: readonly string[]) =>
  runRemoteGit(repo.dir, args, editorOff(), {
    mode: repo.isProject ? "network" : "local",
    ownerHooks: repo.isProject,
    timeoutMs: Scm.SCM_COMMIT_TIMEOUT_MS,
  });

const unmergedCount = (repo: Scm.ScmRepo) =>
  Scm.readStatus(repo).pipe(Effect.map((s) => s.entries.filter((e) => e.kind === "unmerged").length));

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export type FlowOutcome = { readonly outcome: "done" | "conflicts"; readonly message: string };

/**
 * After a rebase step: done, or stopped on conflicts. A step that failed for any other reason goes
 * back to where the branch was (`undo`), so the owner is never left in a half-done rebase.
 */
const settle = (repo: Scm.ScmRepo, failed: RemoteRunError | null, message: string, undo: boolean): Effect.Effect<FlowOutcome, ScmRefused> =>
  Effect.gen(function* () {
    const left = yield* unmergedCount(repo);
    const now = yield* inProgress(repo);
    if (now !== null && left > 0) return { outcome: "conflicts", message: `${plural(left, "file")} changed on both sides` } as const;
    if (failed === null && left > 0) {
      // The commits moved; the uncommitted changes git set aside clash with them.
      return { outcome: "conflicts", message: "Your uncommitted changes clash with what was pulled. Git also keeps them in a stash." } as const;
    }
    if (failed === null) return { outcome: "done", message } as const;
    if (undo && now?.operation === "rebase") yield* Scm.scmWrite(repo, ["rebase", "--abort"]).pipe(Effect.ignore);
    return yield* Effect.fail(Scm.scmToRefused(repo, "git could not finish")(failed));
  });

const ran = <A>(step: Effect.Effect<A, RemoteRunError>) =>
  step.pipe(
    Effect.as(null),
    Effect.catch((e: RemoteRunError) => Effect.succeed(e)),
  );

/**
 * Puts the branch's own commits on top of its upstream as last fetched. MUST run under `withGit`.
 * Uncommitted changes are set aside and put back by git itself (`--autostash`). Stops at the first
 * conflict and leaves it for the owner; never touches a remote.
 */
export const rebaseOnUpstream = (repo: Scm.ScmRepo): Effect.Effect<FlowOutcome, ScmRefused> =>
  Effect.gen(function* () {
    if ((yield* inProgress(repo)) !== null) return yield* Effect.fail(refused("busy", "Finish the merge in progress first"));
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(Scm.scmToRefused(repo, "git could not read HEAD")));
    if (!heads.ref.startsWith("refs/heads/") || !FULL_SHA.test(heads.head)) return yield* Effect.fail(refused("no-upstream", "Check out a branch to pull"));
    if (!FULL_SHA.test(heads.upstream)) return yield* Effect.fail(refused("no-upstream", "This branch has no upstream"));
    const behind = yield* Scm.scmReadValue(repo, ["rev-list", "--count", `${heads.head}..${heads.upstream}`]);
    if (behind === "0") return { outcome: "done", message: "Already up to date" } as const;
    const failed = yield* ran(
      committing(repo, [
        "-c",
        "rebase.updateRefs=false",
        "-c",
        "rebase.autoSquash=false",
        "rebase",
        "--autostash",
        "--rebase-merges",
        "--no-stat",
        "-q",
        heads.upstream,
      ]),
    );
    return yield* settle(repo, failed, `Pulled ${plural(Number(behind), "commit")}`, true);
  });

/** Merges `sha` into the branch, whose changes are all committed. Stops at conflicts and leaves them in the files. */
export const mergeIn = (repo: Scm.ScmRepo, sha: string): Effect.Effect<FlowOutcome, ScmRefused> =>
  Effect.gen(function* () {
    if (!FULL_SHA.test(sha)) return yield* Effect.fail(refused("changed", "There is nothing to merge"));
    const failed = yield* ran(committing(repo, ["-c", "merge.conflictStyle=merge", "merge", "--no-ff", "--no-edit", "--no-stat", "-q", sha]));
    return yield* settle(repo, failed, "Merged", false);
  });

/** "Finish merge": marks the files whose conflicts were edited out as resolved, then commits (or goes on with a rebase). */
export const finish = (repo: Scm.ScmRepo, entries: ReadonlyArray<ScmEntry>): Effect.Effect<FlowOutcome, ScmRefused> =>
  Effect.gen(function* () {
    const now = yield* inProgress(repo);
    if (now === null) return yield* Effect.fail(refused("changed", "Nothing is being merged any more"));
    const unmerged = entries.filter((e) => e.kind === "unmerged");
    const counts = yield* Effect.forEach(unmerged, (e) => conflictsIn(repo, e), { concurrency: 4 });
    const open = counts.filter((n) => n > 0).length;
    if (open > 0) return yield* Effect.fail(refused("changed", `${plural(open, "file")} still ${open === 1 ? "has" : "have"} conflicts`));
    if (unmerged.length > 0) {
      yield* Scm.scmWrite(repo, ["add", "--", ...unmerged.map((e) => e.path)]).pipe(Effect.mapError(Scm.scmToRefused(repo, "git could not mark the files resolved")));
    }
    if (now.operation === "rebase") {
      const failed = yield* ran(committing(repo, ["rebase", "--continue"]));
      return yield* settle(repo, failed, "Rebase finished", false);
    }
    // `strip` drops the "# Conflicts:" lines git leaves in the message.
    const failed = yield* ran(committing(repo, ["commit", "-q", "--no-edit", "--cleanup=strip"]));
    return yield* settle(repo, failed, now.operation === "merge" ? "Merge finished" : now.operation === "revert" ? "Revert finished" : "Cherry-pick finished", false);
  });

/** "Cancel merge": the branch goes back to where it was before. */
export const cancel = (repo: Scm.ScmRepo): Effect.Effect<{ readonly message: string }, ScmRefused> =>
  Effect.gen(function* () {
    const now = yield* inProgress(repo);
    if (now === null) return yield* Effect.fail(refused("changed", "Nothing is being merged any more"));
    yield* Scm.scmWrite(repo, [now.operation, "--abort"], { timeoutMs: null }).pipe(Effect.mapError(Scm.scmToRefused(repo, "git could not cancel")));
    return { message: now.operation === "merge" ? "Merge cancelled" : now.operation === "rebase" ? "Rebase cancelled" : now.operation === "revert" ? "Revert cancelled" : "Cherry-pick cancelled" };
  });
