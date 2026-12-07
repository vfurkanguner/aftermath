import { SCM_MESSAGE_MAX, type ScmPr, ScmRefused } from "@aftermath/contracts";
import { Effect } from "effect";
import { CHECKS_PENDING_EXIT, isNoPr, parseChecks, parsePrView, PR_CHECK_FIELDS, PR_CREATE_TIMEOUT_MS, PR_VIEW_FIELDS, runGh, unavailable } from "../gh.js";
import { readHeads } from "../sync.js";
import { isPlainBranchName } from "./paths.js";
import { type ScmRepo, scmRead, scmReadValue, scmToRefused } from "./scm-service.js";

/*
 * Git panel part 2 §S5: the current branch's pull request, and a new one, through `gh` on the
 * project checkout. Nothing here pushes: Create is refused unless the branch is already on its
 * remote and not ahead of it.
 */

const refused = (reason: ScmRefused["reason"], message: string) => new ScmRefused({ reason, message });

type BranchFacts = {
  readonly branch: string;
  /** The PR's default base: the remote's HEAD branch, else main / master. */
  readonly base: string;
  readonly upstream: string;
  readonly ahead: number;
};

const branchFacts = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const heads = yield* readHeads(repo.dir).pipe(Effect.mapError(scmToRefused(repo, "git could not read HEAD")));
    if (!heads.ref.startsWith("refs/heads/")) return null;
    const branch = heads.ref.slice("refs/heads/".length);
    const upstream = yield* scmReadValue(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    const remote = upstream.includes("/") ? (upstream.split("/")[0] ?? "origin") : "origin";
    const remoteHead = yield* scmReadValue(repo, ["symbolic-ref", "-q", "--short", `refs/remotes/${remote}/HEAD`]).pipe(
      Effect.catch(() => Effect.succeed("")),
    );
    let base = remoteHead.startsWith(`${remote}/`) ? remoteHead.slice(remote.length + 1) : "";
    if (base === "") {
      for (const name of ["main", "master"]) {
        if ((yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]).pipe(Effect.catch(() => Effect.succeed("")))) !== "") {
          base = name;
          break;
        }
      }
    }
    let ahead = 0;
    if (upstream !== "") {
      const n = yield* scmReadValue(repo, ["rev-list", "--count", "@{upstream}..HEAD"]).pipe(Effect.catch(() => Effect.succeed("0")));
      ahead = Number(n) || 0;
    }
    return { branch, base: base || "main", upstream, ahead } satisfies BranchFacts;
  });

export const prStatus = (repo: ScmRepo): Effect.Effect<ScmPr, ScmRefused> =>
  Effect.gen(function* () {
    const facts = yield* branchFacts(repo);
    if (facts === null) return { state: "no-branch" } as const;
    const view = yield* runGh(repo.dir, ["pr", "view", facts.branch, "--json", PR_VIEW_FIELDS]);
    if (!view.ok) {
      if (isNoPr(view)) {
        return {
          state: "none",
          branch: facts.branch,
          base: facts.base,
          pushed: facts.upstream !== "" && facts.ahead === 0,
          isBase: facts.branch === facts.base,
        } as const;
      }
      return unavailable(view);
    }
    const pr = yield* Effect.try({ try: () => parsePrView(view.stdout), catch: () => refused("gh", "gh answered something unreadable") });
    const checksRun = yield* runGh(repo.dir, ["pr", "checks", String(pr.number), "--json", PR_CHECK_FIELDS], { acceptExit: [CHECKS_PENDING_EXIT, 1] });
    const checks = checksRun.ok ? yield* Effect.try({ try: () => parseChecks(checksRun.stdout), catch: () => refused("gh", "gh answered something unreadable") }).pipe(Effect.catch(() => Effect.succeed([]))) : [];
    return { state: "pr", branch: facts.branch, ...pr, checks } as const;
  });

const readable = (branch: string) => {
  const leaf = branch.split("/").at(-1) ?? branch;
  const words = leaf.replace(/[-_]+/g, " ").trim();
  return words === "" ? branch : `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;
};

/** A title and body drafted from the branch: its commits since the base and a diffstat. */
export const prDraft = (repo: ScmRepo) =>
  Effect.gen(function* () {
    const facts = yield* branchFacts(repo);
    if (facts === null) return yield* Effect.fail(refused("no-upstream", "Check out a branch first"));
    const baseRef = (yield* scmReadValue(repo, ["rev-parse", "--verify", "-q", `${facts.upstream.split("/")[0] || "origin"}/${facts.base}`]).pipe(
      Effect.catch(() => Effect.succeed("")),
    )) || facts.base;
    const subjects = (yield* scmRead(repo, ["log", "--no-merges", "--format=%s", `${baseRef}..HEAD`, "--"]).pipe(Effect.catch(() => Effect.succeed(""))))
      .split("\n")
      .filter((l) => l.trim() !== "");
    const stat = (yield* scmRead(repo, ["diff", "--no-color", "--stat=100", `${baseRef}...HEAD`, "--"]).pipe(Effect.catch(() => Effect.succeed("")))).trim();
    const title = subjects.length === 1 ? (subjects[0] ?? "") : readable(facts.branch);
    const body = [
      subjects.length > 0 ? `## Changes\n\n${subjects.reverse().map((s) => `- ${s}`).join("\n")}` : "",
      stat === "" ? "" : `\n\n<details><summary>Files</summary>\n\n\`\`\`\n${stat}\n\`\`\`\n</details>`,
    ].join("");
    return { title, body: body.trim(), base: facts.base };
  });

/** `gh pr create` for the current branch; refused unless it is pushed and not the base. */
export const prCreate = (repo: ScmRepo, input: { readonly title: string; readonly body: string; readonly draft: boolean; readonly base: string }) =>
  Effect.gen(function* () {
    const facts = yield* branchFacts(repo);
    if (facts === null) return yield* Effect.fail(refused("no-upstream", "Check out a branch first"));
    const title = input.title.trim();
    if (title === "") return yield* Effect.fail(refused("empty-message", "Give the pull request a title"));
    if (title.length > 256 || input.body.length > SCM_MESSAGE_MAX) return yield* Effect.fail(refused("not-allowed", "The title or description is too long"));
    if (!isPlainBranchName(input.base)) return yield* Effect.fail(refused("not-allowed", "That is not a valid base branch"));
    if (facts.branch === input.base) return yield* Effect.fail(refused("not-allowed", `${facts.branch} is the base branch; switch to a feature branch`));
    if (facts.upstream === "") return yield* Effect.fail(refused("no-upstream", "Publish the branch first"));
    if (facts.ahead > 0) return yield* Effect.fail(refused("not-allowed", "Push your commits first"));
    const args = ["pr", "create", "--head", facts.branch, "--base", input.base, "--title", title, "--body-file", "-", ...(input.draft ? ["--draft"] : [])];
    const r = yield* runGh(repo.dir, args, { stdin: input.body, timeoutMs: PR_CREATE_TIMEOUT_MS });
    if (!r.ok) {
      const why = unavailable(r);
      return yield* Effect.fail(refused("gh", why.hint));
    }
    const url = (r.stdout.split("\n").map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l)).at(-1)) ?? "";
    const number = Number(/\/pull\/(\d+)/.exec(url)?.[1] ?? 0);
    return { url, number };
  });
