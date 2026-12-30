import { ScmRefused } from "@aftermath/contracts";
import { Effect } from "effect";
import { fetchBase, push, scmRead, scmReadValue, type ScmRepo, scmToRefused, scmWrite } from "../scm/scm-service.js";
import { askingScm } from "./index.js";
import type { Forge, ForgeMerged } from "./types.js";

/*
 * "Take back" where the place has no revert of its own: the merge undone in one new commit, made
 * without touching any checkout, on a branch of its own with a pull request.
 */

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONFLICTS = 1;
const refused = (message: string) => new ScmRefused({ reason: "not-allowed", message });

/** The base as it was before the merge. */
const beforeOf = (repo: ScmRepo, m: ForgeMerged) =>
  Effect.gen(function* () {
    const parents = (yield* scmReadValue(repo, ["show", "-s", "--format=%P", m.tip, "--"])).split(" ").filter((p) => p !== "");
    if (parents.length !== 1) return parents[0] ?? "";
    const n = m.subjects.length;
    // Rebased or fast-forwarded: the branch's own commits are the base's newest ones; squashed: one commit.
    const top = (yield* scmRead(repo, ["log", "--no-color", `--max-count=${Math.max(1, n)}`, "--format=%s", m.tip, "--"]).pipe(Effect.mapError(scmToRefused(repo, "git could not read the merge"))))
      .split("\n")
      .filter((l) => l !== "")
      .reverse();
    const each = n > 1 && top.length === n && top.every((s, i) => s === m.subjects[i]);
    if (each && !m.whole) return yield* Effect.fail(refused("It has too many commits to take back from here"));
    return each ? yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `${m.tip}~${n}^{commit}`]) : parents[0]!;
  });

export const revertBy = (repo: ScmRepo, forge: Forge, number: number) =>
  Effect.gen(function* () {
    const [standing, m] = yield* Effect.all([askingScm(() => forge.standing(number)), askingScm(() => forge.merged(number))], { concurrency: 2 });
    if (standing.state !== "MERGED" || m.tip === "") return yield* Effect.fail(refused("It is not merged"));
    const now = yield* fetchBase(repo, m.base, m.base);
    // Some places give only a commit's first characters.
    const tip = yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `${/^[0-9a-f]{7,64}$/.test(m.tip) ? m.tip : "-"}^{commit}`]);
    if (!FULL_SHA.test(now) || !FULL_SHA.test(tip)) return yield* Effect.fail(refused("The merge could not be found in the repository"));
    const before = yield* beforeOf(repo, { ...m, tip });
    if (!FULL_SHA.test(before)) return yield* Effect.fail(refused("The merge could not be found in the repository"));
    const failed = scmToRefused(repo, "git could not take it back");
    const tree = (yield* scmRead(repo, ["merge-tree", "--write-tree", "--no-messages", "--name-only", `--merge-base=${tip}`, now, before], { acceptExit: [CONFLICTS] }).pipe(Effect.mapError(failed))).split("\n");
    if (tree.length > 2 || !FULL_SHA.test(tree[0] ?? "")) return yield* Effect.fail(refused("The same lines changed again since. Take it back in a thread"));
    if (tree[0] === (yield* scmReadValue(repo, ["rev-parse", `${now}^{tree}`]))) return yield* Effect.fail(refused("Nothing of it is left to take back"));
    const title = `Revert "${m.title}"`;
    const sha = (yield* scmWrite(repo, ["commit-tree", tree[0]!, "-p", now, "-F", "-"], { stdin: `${title}\n\nThis takes back #${number}.\n` }).pipe(Effect.mapError(failed))).trim();
    if (!FULL_SHA.test(sha)) return yield* Effect.fail(refused("git could not take it back"));
    const head = `revert-${number}-${sha.slice(0, 7)}`;
    yield* push(repo, { branch: head, sha });
    // The push made it this repository's upstream too: there is no such local branch.
    yield* scmWrite(repo, ["config", "--remove-section", `branch.${head}`]).pipe(Effect.ignore);
    return yield* askingScm(() => forge.create({ head, base: m.base, title, body: `This takes back #${number}.`, reviewers: [], draft: false }));
  });
