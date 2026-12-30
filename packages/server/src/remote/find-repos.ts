import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import { FOUND_REPOS_MAX, type FoundRepo, normalizeGitRemote } from "@aftermath/contracts";

/*
 * Onboarding's Projects step (UI v2 Goal 6): the git repositories on this Mac, without asking the
 * owner to browse for each one. Looks in the home's usual code folders (and the added projects'
 * parents), a couple of levels down, never inside a repository, a hidden folder or `node_modules`.
 * Reads `.git/config` for `origin` instead of running git, so a scan of a full disk stays quick.
 */

/** The home's usual code folders, looked at two levels down. */
const CODE_FOLDERS = [
  "Developer",
  "Development",
  "Projects",
  "projects",
  "Code",
  "code",
  "src",
  "dev",
  "repos",
  "Repos",
  "git",
  "GitHub",
  "github",
  "workspace",
  "Workspace",
  "Sites",
  "Documents/GitHub",
  "Documents/Projects",
  "Documents/Code",
];
const SKIP = new Set(["node_modules", "Library", "Applications", "Pictures", "Music", "Movies", "Downloads"]);
/**
 * The home folders macOS guards (TCC): reading them shows "would like to access files in your
 * Desktop folder" unprompted. Looked in only when an added project already lives in one.
 */
const GUARDED = ["Desktop", "Documents"];
/** Directories read in all (a home with thousands of folders stops here). */
const MAX_VISITS = 4000;
const DEFAULT_BUDGET_MS = 3000;

export interface FindReposOptions {
  readonly home?: string;
  readonly near?: ReadonlyArray<string>;
  readonly budgetMs?: number;
  readonly max?: number;
  /** Only this folder: itself, or two levels below it. */
  readonly only?: string;
}

/** `origin`'s url in a `.git/config` (else the first remote's), or null. */
export const originUrl = (config: string): string | null => {
  let section: string | null = null;
  const urls = new Map<string, string>();
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^\[\s*remote\s+"([^"]+)"\s*\]$/.exec(line);
    if (head !== null) {
      section = head[1]!;
      continue;
    }
    if (line.startsWith("[")) {
      section = null;
      continue;
    }
    const kv = /^url\s*=\s*(.+)$/.exec(line);
    if (section !== null && kv !== null && !urls.has(section)) urls.set(section, kv[1]!.trim());
  }
  return urls.get("origin") ?? urls.values().next().value ?? null;
};

const isDir = (path: string) => stat(path).then((s) => s.isDirectory(), () => false);

/** The repositories under the usual folders and `near`, the most recently changed first. */
export const findRepos = async (options: FindReposOptions = {}): Promise<FoundRepo[]> => {
  const home = options.home ?? homedir();
  const deadline = Date.now() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const max = options.max ?? FOUND_REPOS_MAX;
  const near = (options.near ?? []).filter((p) => isAbsolute(p));
  const inside = (folder: string, path: string) => path === folder || path.startsWith(`${folder}${sep}`);
  // A guarded folder the owner already keeps a project in has been allowed (or will be anyway).
  const allowed = new Set(GUARDED.filter((g) => near.some((p) => inside(join(home, g), p))));
  const guarded = (name: string) => GUARDED.includes(name) && !allowed.has(name);
  // [folder, levels still to go down]; the home itself only one level (its direct children).
  const roots: Array<readonly [string, number]> = options.only !== undefined ? [[options.only, 2]] : [
    ...CODE_FOLDERS.filter((f) => !guarded(f.split("/")[0]!)).map((f) => [join(home, f), 2] as const),
    ...near.map((p) => [p, 1] as const),
    [home, 1],
  ];
  // The most levels each folder has been walked with: a folder first reached at the bottom of one
  // root (only probed) is walked again when a later root reaches it with levels to spare.
  const seen = new Map<string, number>();
  const found = new Map<string, FoundRepo>();
  let visits = 0;

  const probe = async (dir: string): Promise<boolean> => {
    const git = join(dir, ".git");
    const s = await stat(git).catch(() => null);
    // A `.git` file is a worktree or a submodule: part of another project, not one of its own.
    if (s === null || !s.isDirectory()) return false;
    const config = await readFile(join(git, "config"), "utf8").catch(() => "");
    const url = originUrl(config);
    found.set(dir, { name: basename(dir), path: dir, remote: url === null ? null : normalizeGitRemote(url), changedAt: s.mtimeMs });
    return true;
  };

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (visits >= MAX_VISITS || Date.now() > deadline) return;
    const real = await realpath(dir).catch(() => null);
    if (real === null) return;
    const before = seen.get(real);
    if (before !== undefined && before >= depth) return;
    seen.set(real, depth);
    visits++;
    if (before === undefined ? await probe(real) : found.has(real)) return;
    if (depth === 0) return;
    const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
    const children = entries.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith(".") && !SKIP.has(e.name));
    for (const child of children) await walk(join(real, child.name), depth - 1);
  };

  for (const [root, depth] of roots) {
    if (!(await isDir(root))) continue;
    // The home is never a project itself: only its children are looked at.
    const real = await realpath(root).catch(() => root);
    if (options.only === undefined && real === (await realpath(home).catch(() => home))) {
      seen.set(real, depth);
      const entries = await readdir(real, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if ((e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith(".") && !SKIP.has(e.name) && !guarded(e.name)) await walk(join(real, e.name), depth - 1);
      }
      continue;
    }
    await walk(root, depth);
  }
  return [...found.values()].sort((a, b) => b.changedAt - a.changedAt || a.name.localeCompare(b.name)).slice(0, max);
};

/** The repositories in one folder the owner chose: itself, or those up to two levels below it. */
export const reposUnder = (folder: string): Promise<FoundRepo[]> => findRepos({ only: folder });
