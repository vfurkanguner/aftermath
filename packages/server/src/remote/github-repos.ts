import { homedir } from "node:os";
import { GITHUB_REPOS_MAX, type GithubRepo, type GithubRepos } from "@aftermath/contracts";
import { Effect } from "effect";
import { runGh, unavailable } from "../git/gh.js";
import { parseGithubRepo } from "./clone-repo.js";

/* The repositories "Clone from GitHub" lists, as the owner's own `gh` sees them. */

const PAGE = 100;
/** Pages asked for at once after the first (about two seconds each). */
const AT_ONCE = 3;
/** One line per repository, so ten pages stay far below `runGh`'s output cap. */
const JQ = ".[] | [.full_name, (.private | tostring), (.pushed_at // \"\")] | @tsv";

export const parseRepoLines = (stdout: string): GithubRepo[] =>
  stdout.split("\n").flatMap((line) => {
    const [name, priv, pushedAt] = line.split("\t");
    return name === undefined || parseGithubRepo(name) === null ? [] : [{ name, private: priv === "true", pushedAt: pushedAt === undefined || pushedAt === "" ? null : pushedAt }];
  });

const page = (n: number) => runGh(homedir(), ["api", `user/repos?per_page=${PAGE}&sort=pushed&page=${n}`, "--hostname", "github.com", "--jq", JQ]);
const isFull = (stdout: string) => stdout.trim().split("\n").length >= PAGE;

export const listGithubRepos: Effect.Effect<GithubRepos> = Effect.gen(function* () {
  const first = yield* page(1);
  if (!first.ok) return { state: unavailable(first).reason, repos: [] };
  // By name: a push while the pages are read moves a repository onto the next one.
  const repos = new Map(parseRepoLines(first.stdout).map((r) => [r.name, r]));
  let more = isFull(first.stdout);
  for (let n = 2; more && n <= GITHUB_REPOS_MAX / PAGE; n += AT_ONCE) {
    const pages = Array.from({ length: AT_ONCE }, (_, i) => n + i).filter((i) => i <= GITHUB_REPOS_MAX / PAGE);
    for (const r of yield* Effect.all(pages.map(page), { concurrency: AT_ONCE })) {
      // A later page that failed leaves the others: a shorter list is still one to pick from.
      if (r.ok) for (const repo of parseRepoLines(r.stdout)) if (!repos.has(repo.name)) repos.set(repo.name, repo);
      more = more && r.ok && isFull(r.stdout);
    }
  }
  return { state: "ok" as const, repos: [...repos.values()] };
});
