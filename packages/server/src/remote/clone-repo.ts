import { execFile } from "node:child_process";
import { mkdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { CloneFailed, forgeOfHost, type FoundRepo, normalizeGitRemote } from "@aftermath/contracts";
import { resolveGh } from "../git/gh.js";

/*
 * Onboarding's Projects step, "Clone a repository" (UI v2, V2OnbProjects): cloned into the home's
 * code folder, then added like a found one. `owner/repo` is GitHub's; any other place takes an https
 * or ssh address (never a path or an option): git gets a URL built here, after `--`.
 */

/** Where a clone goes: the first of these that exists in the home, else `~/Developer` (made). */
const CLONE_FOLDERS = ["Developer", "Development", "Projects", "Code", "code", "src", "dev", "repos"];
const CLONE_TIMEOUT_MS = 10 * 60_000;
const GITHUB_URL = "https://github.com/";

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/;
const NAME = /^[A-Za-z0-9_.][A-Za-z0-9._-]{0,99}$/;

/** `owner/repo` from `owner/repo`, `https://github.com/owner/repo(.git)` or `git@github.com:owner/repo.git`; null otherwise. */
export const parseGithubRepo = (input: string): { readonly owner: string; readonly name: string } | null => {
  const text = input.trim();
  const path =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/(.+)$/i.exec(text)?.[1] ??
    /^(?:ssh:\/\/)?git@github\.com[:/](.+)$/i.exec(text)?.[1] ??
    (/^[^/:@\s]+\/[^/:@\s]+$/.test(text) ? text : null);
  if (path === null) return null;
  const [owner, raw, ...rest] = path.replace(/\/+$/, "").split("/");
  if (owner === undefined || raw === undefined || rest.length > 0) return null;
  const name = raw.replace(/\.git$/i, "");
  if (!OWNER.test(owner) || !NAME.test(name) || name === "." || name === "..") return null;
  return { owner, name };
};

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,252}[a-z0-9])?$/i;
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._~-]{0,254}$/;
/** What to clone (pure): GitHub as above, or a repository's https or ssh address anywhere else; null: neither. */
export const parseCloneSource = (input: string): { readonly url: string; readonly name: string } | null => {
  const github = parseGithubRepo(input);
  if (github !== null) return { url: `${GITHUB_URL}${github.owner}/${github.name}.git`, name: github.name };
  const text = input.trim();
  const web = /^(https:\/\/)?([^/:@\s]+\.[^/:@\s]+)(:\d{1,5})?\/([^?#\s]+)$/i.exec(text);
  const ssh = /^(?:ssh:\/\/([\w][\w.-]*)@([^/:@\s]+)(:\d{1,5})?\/|([\w][\w.-]*)@([^/:@\s]+):(?!\/))([^?#\s]+)$/i.exec(text);
  const host = web?.[2] ?? ssh?.[2] ?? ssh?.[5] ?? "";
  if (!HOST.test(host) || forgeOfHost(host) === "github") return null;
  // A page of the repository on GitLab: what is before `/-/`.
  const path = (web?.[4] ?? ssh?.[6] ?? "").split("/-/")[0]!.replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = path.split("/");
  if (parts.length < 2 || !parts.every((p) => SEGMENT.test(p) && p !== "." && p !== "..")) return null;
  const name = parts.at(-1)!;
  if (web !== null) return { url: `https://${host}${web[3] ?? ""}/${path}.git`, name };
  return ssh?.[1] === undefined ? { url: `${ssh![4]}@${host}:${path}.git`, name } : { url: `ssh://${ssh[1]}@${host}${ssh[3] ?? ""}/${path}.git`, name };
};

const exists = (path: string) => stat(path).then(() => true, () => false);

/** The folder clones go into: an existing usual code folder, else `~/Developer`. */
export const cloneFolder = async (home: string): Promise<string> => {
  for (const f of CLONE_FOLDERS) if (await exists(join(home, f))) return join(home, f);
  const made = join(home, "Developer");
  await mkdir(made, { recursive: true });
  return made;
};

/** Clones `repo` into the code folder; fails with why. `git` is the binary (tests pass their own). */
export const cloneRepo = async (repo: string, options: { readonly home?: string; readonly git?: string; /** `gh`, for its sign-in; null: none. */ readonly gh?: string | null; readonly timeoutMs?: number } = {}): Promise<FoundRepo> => {
  const parsed = parseCloneSource(repo);
  if (parsed === null) throw new CloneFailed({ reason: "invalid" });
  const folder = await cloneFolder(options.home ?? homedir());
  const dest = join(folder, parsed.name);
  // Claimed atomically (a non-recursive mkdir fails on EEXIST): two clones of the same name at
  // once never share `dest`, so the cleanup below only ever removes a folder this call made. git
  // clones into an empty existing folder.
  try {
    await mkdir(dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CloneFailed({ reason: "exists" });
    throw new CloneFailed({ reason: "failed" });
  }
  const { url } = parsed;
  const run = (config: readonly string[]) =>
    new Promise<"done" | "failed" | "timeout">((resolve) => {
      execFile(
        options.git ?? "git",
        [...config, "clone", "--quiet", "--", url, dest],
        // No prompt: a private repository without credentials fails instead of hanging.
        { timeout: options.timeoutMs ?? CLONE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
        (error) => resolve(error === null ? "done" : error.killed === true ? "timeout" : "failed"),
      );
    });
  let result = await run([]);
  if (result === "failed" && url.startsWith(GITHUB_URL)) {
    // Git's own sign-in has no access (none, or another account's): the GitHub CLI's, for this clone
    // alone. The empty helper drops git's own ones first: git would hand them gh's token to keep.
    const gh = options.gh === undefined ? await resolveGh() : options.gh;
    const helper = "credential.https://github.com.helper=";
    if (gh !== null) result = await run(["-c", helper, "-c", `${helper}!'${gh.replaceAll("'", "'\\''")}' auth git-credential`]);
  }
  if (result !== "done") {
    // A killed or failed clone can leave a half-made folder: `dest` was claimed above, so it is
    // this clone's; left behind, every retry would fail as `exists`.
    await rm(dest, { recursive: true, force: true }).catch(() => undefined);
    throw new CloneFailed({ reason: "failed" });
  }
  const path = await realpath(dest);
  return { name: parsed.name, path, remote: normalizeGitRemote(url), changedAt: Date.now() };
};
