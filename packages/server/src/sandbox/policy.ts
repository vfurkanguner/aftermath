import { MORE_AGENT_SECRET_PATHS } from "@aftermath/agent-cli";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { insideWriteRoot, sandboxPathShapeIssue } from "@aftermath/agent-claude";
import {
  MERGE_ENVIRONMENT_FILE,
  RISK_POLICY_FILE,
  WORKFLOW_CONFIG_FILE,
  type SandboxPathIssue,
  type SandboxPolicy,
  type SandboxPrefs,
} from "@aftermath/contracts";
import { ATTACHMENTS_DIR, attachmentThreadFolder } from "../config.js";
import { childPathDirs } from "../login-path.js";

/**
 * A sandboxed thread's write policy (spec §10.6 ruling 6, coordinator rulings R9-1 and R9-3).
 * Path arithmetic plus `realpath` lookups: only the cwd's realpath is cached (the plan's "one
 * cached realpath per cwd"); every other entry is resolved again on every turn, so a path later
 * swapped for a symlink into a credential root fails that turn's check.
 */

/** Package-manager caches a build writes, relative to the home dir (pnpm's macOS store included). */
export const CACHE_WRITE_DIRS = [".cache", "Library/Caches", "Library/pnpm", ".local/share/pnpm"] as const;

/** Programs an agent's own CLI keeps in a cache and runs outside this turn's sandbox (OpenCode's ripgrep and language servers). */
const CACHE_PROGRAM_DIRS = [".cache/opencode"] as const;

/** pnpm's macOS home (PNPM_HOME: its global bin, usually on PATH) and its store inside it. */
const PNPM_HOME_DIR = "Library/pnpm";
/**
 * The single named exception to R9-7c (coordinator ruling): `~/Library/pnpm/store` is a cache
 * write root even though it sits inside the PATH dir `~/Library/pnpm`. It is content-addressed,
 * not on PATH, and a sandboxed `pnpm install` needs it. `~/Library/pnpm` itself and every other
 * child of it stay refused.
 */
export const PNPM_STORE_EXCEPTION = `${PNPM_HOME_DIR}/store`;

/**
 * Temp roots every shell command may write: the OS temp dir, and on macOS `/private/tmp` (what
 * `/tmp` resolves to there). Linux has no `/private` (Cloud 1).
 */
export const tempWriteDirsFor = (platform: NodeJS.Platform, osTemp: string): ReadonlyArray<string> =>
  platform === "darwin" ? [osTemp, "/private/tmp"] : [...new Set([osTemp, "/tmp"])];
/** Temp roots every shell command may write. */
export const TEMP_WRITE_DIRS: ReadonlyArray<string> = tempWriteDirsFor(process.platform, tmpdir());

/**
 * The temp dir the Claude CLI points a sandboxed Bash command's `TMPDIR` at (measured on a card
 * run: `TMPDIR=/tmp/claude-501`), by its real path on macOS; null elsewhere (Linux's seccomp
 * cannot filter unix sockets by path, so no socket dir is offered there).
 */
export const cliSandboxTempDirFor = (platform: NodeJS.Platform, uid: number): string | null =>
  platform === "darwin" ? `/private/tmp/claude-${uid}` : null;

/** The CLI's default config home and its global state file, under the home dir. */
const CLAUDE_DIR = ".claude";
const CLAUDE_STATE_FILE = ".claude.json";
/**
 * Codex's own home (the seeded `codex-default` account's `CODEX_HOME`): `auth.json` holds its
 * ChatGPT or API-key login in plain text, `config.toml` may hold MCP secrets. Read denied and
 * write protected as a whole, like an account config dir; the Codex app-server reads it outside
 * the command sandbox.
 */
const CODEX_DIR = ".codex";
/**
 * Google's agents' home: the Gemini CLI keeps its OAuth login in `oauth_creds.json` there, and
 * Antigravity's settings may name projects and keys. Read denied and write protected as a whole,
 * as Codex's. A sandboxed Antigravity turn's `agy` child (and so every command it runs, confined
 * with it) gets back only agy's own folders to read and its runtime state to write
 * (`confineAntigravity`: `AGY_READ_DIRS`, `AGY_WRITE_DIRS`); `oauth_creds.json`, settings, rules,
 * hooks and MCP config stay unreadable or unwritable to it.
 */
export const GEMINI_DIR = ".gemini";
const ROOT = "/";
const SEP = "/";
/**
 * Review P9-I2, Ruling P9-I2b: the project-layer Claude Code paths a sandboxed command may never
 * write, relative to the turn's cwd and to every worktree root of the project: the WHOLE `.claude`
 * directory and `.mcp.json`. The CLI reads them on its next launch (`settingSources` holds
 * `project` and `local`): settings and their hooks, and also agent and skill frontmatter
 * (`.claude/agents/*.md`, `.claude/skills/*\/SKILL.md`), whose hooks and MCP servers run outside
 * the sandbox, so a planted one would run with the owner's rights: R9-1, one level down. A list
 * of files inside `.claude` kept being bypassable through a sibling, so the directory goes as a
 * whole. Denied whether or not they exist, so creating, renaming or replacing them is refused too.
 *
 * Measured with the pinned CLI (cli-sandbox-blocks-project-claude-writes): the CLI itself, outside
 * the sandbox, creates `<cwd>/.claude/.cc-writes` when a turn starts, so `.claude` exists by the
 * time sandboxed Bash runs. Nothing can be created inside it, and it cannot be renamed or swapped
 * for a symlink.
 */
export const PROJECT_CLAUDE_DENIED = [".claude", ".mcp.json"] as const;

/**
 * C0 §1: the other rule files a sandboxed command may not write, at the top of the cwd and of every
 * project root (`denyWrite`). Deeper ones (`sub/AGENTS.md`) are left to the approval gate and the
 * diff gates (`isRuleFile`): the sandbox takes fixed paths, not patterns.
 */
const TOP_LEVEL_RULE_FILES = [
  "CLAUDE.md",
  "CLAUDE.local.md",
  "AGENTS.md",
  ".github/workflows",
  RISK_POLICY_FILE,
  MERGE_ENVIRONMENT_FILE,
  WORKFLOW_CONFIG_FILE,
] as const;

/**
 * Files at the top of a project that make another program run something later: an editor's tasks
 * and settings when the owner opens the folder, a submodule's URL. Denied to sandboxed commands
 * only, as sandbox-runtime does; they are no rule files (`isRuleFile`), so an agent's edit tools
 * may still change them, through the approval gate and into the diff.
 */
const TOP_LEVEL_TOOL_CONFIG = [".vscode", ".idea", ".gitmodules"] as const;

/** Top-level dirs (`/Users`, `/Volumes`, `/private`, …) are never write roots: depth ≤ 1. */
const TOP_LEVEL_DEPTH = 1;

/** At most this many cwds keep a cached realpath. */
const CWD_REALPATH_CACHE_MAX = 512;
const cwdRealpaths = new Map<string, string>();

/** At most this many symlink hops are followed for a path that does not fully resolve. */
const MAX_LINK_HOPS = 40;

/**
 * A symlink's target as an absolute, normalised path; `null` when `path` is no symlink. A
 * relative target resolves against the REAL path of the link's parent, as the kernel does (the
 * lexical parent differs when it is reached through another symlink).
 */
const linkTarget = (path: string, hops: number): string | null => {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    return resolve(realpathOrSelf(dirname(path), hops + 1), readlinkSync(path));
  } catch {
    return null;
  }
};

/**
 * `realpath(path)`, uncached, with the native call: it returns the file system's own spelling
 * (APFS is case-insensitive, so `/users/x` → `/Users/x`, `.CLAUDE` → `.claude`), as `config.ts`
 * does for the data dir. A path that does not exist yet resolves through its nearest existing
 * ancestor (`/var/x/new` → `/private/var/x/new`). A dangling symlink on the way is followed to
 * its target, so a link into `~/.claude/new` counts as inside `~/.claude`.
 */
/** True only when `path` itself is absent (ENOENT); any other lstat error is left to realpath. */
const missing = (path: string): boolean => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};

export const realpathOrSelf = (path: string, hops = 0): string => {
  // A bad entry stays as given, so the shape checks still see (and refuse) it.
  const shape = sandboxPathShapeIssue(path);
  if (shape !== null && shape !== "too-long") return path;
  let head = path;
  const tail: string[] = [];
  while (head !== ROOT && head !== "") {
    // A name that does not exist (and is no dangling link: lstat sees a link itself) can neither
    // resolve nor be followed: go up without a throwing realpath. Most protected locations do not
    // exist, and a thrown error per name was most of a policy's cost.
    if (missing(head)) {
      tail.unshift(basename(head));
      head = dirname(head);
      continue;
    }
    try {
      return join(realpathSync.native(head), ...tail);
    } catch {
      const target = hops < MAX_LINK_HOPS ? linkTarget(head, hops) : null;
      if (target !== null) return realpathOrSelf(join(target, ...tail), hops + 1);
      tail.unshift(basename(head));
      head = dirname(head);
    }
  }
  return path;
};

/** The OS temp dirs a sandboxed Bash may write, resolved (auto-mode approvals: the gate's writable roots). */
export const tempWriteRoots = (): ReadonlyArray<string> => TEMP_WRITE_DIRS.map((p) => realpathOrSelf(p));

/**
 * The cwd's realpath, cached (only a resolved path is cached, never a miss). For the thread's
 * cwd only: nothing else may go through this cache (R9-3 re-resolves every other entry).
 */
export const realpathCached = (cwd: string): string => {
  const hit = cwdRealpaths.get(cwd);
  if (hit !== undefined) return hit;
  let real: string;
  try {
    real = realpathSync.native(cwd);
  } catch {
    return cwd;
  }
  if (cwdRealpaths.size >= CWD_REALPATH_CACHE_MAX) {
    const oldest = cwdRealpaths.keys().next().value;
    if (oldest !== undefined) cwdRealpaths.delete(oldest);
  }
  cwdRealpaths.set(cwd, real);
  return real;
};

/**
 * The OS account's own home (from the user database, not `$HOME`): a test's scratch `HOME` may
 * differ, and the owner's real home must never become writable whatever `HOME` says.
 */
const accountHome = (): string | null => {
  try {
    const home = userInfo().homedir;
    return home === "" ? null : home;
  } catch {
    return null;
  }
};

/** `/System/Volumes/Data/Users/x` is `/Users/x` (case-folded form). */
const FIRMLINK_PREFIX = /^\/system\/volumes\/data(?=\/)/;
/** What still folds to `/system/volumes` or below is a volume mount itself: never a write root. */
const SYSTEM_VOLUMES = "/system/volumes";
/** `/var` and `/private/var` themselves are never write roots (the `/var/folders` temp subtree is). */
const VAR_ROOTS = ["/var", "/private/var"] as const;

/**
 * Paths compare case-folded (and Unicode-normalised): a second layer beside the native realpath,
 * since APFS treats `.CLAUDE` and `.claude` as one name even where no realpath resolves. On a
 * case-sensitive volume this can only refuse more, never less.
 */
const foldUncached = (path: string): string =>
  path
    .normalize("NFKC")
    .toUpperCase()
    .toLowerCase()
    // The Data volume's firmlink spelling names the same file: compare it as the short one.
    .replace(FIRMLINK_PREFIX, "");

/**
 * `fold` is a pure function of the string (no file system read), so its results are memoised:
 * one policy compares every write root against every protected location and PATH dir, both
 * spellings each, and recomputing the NFKC fold each time was most of a turn's setup. This is not
 * a realpath cache: R9-3's per-turn re-resolution is unchanged. Bounded; cleared when full.
 */
const FOLD_CACHE_MAX = 4_096;
const folded = new Map<string, string>();
export const fold = (path: string): string => {
  const hit = folded.get(path);
  if (hit !== undefined) return hit;
  const value = foldUncached(path);
  if (folded.size >= FOLD_CACHE_MAX) folded.clear();
  folded.set(path, value);
  return value;
};

/**
 * `root` for a path that is `/`, a top-level dir, `/var` or `/private/var` themselves, or a bare
 * firmlink / volume path (anything still folding to `/system/volumes` or below).
 */
const isRootLike = (path: string): boolean => {
  const f = fold(path);
  return (
    path === ROOT ||
    depth(path) <= TOP_LEVEL_DEPTH ||
    depth(f) <= TOP_LEVEL_DEPTH ||
    f === SYSTEM_VOLUMES ||
    f.startsWith(`${SYSTEM_VOLUMES}${SEP}`) ||
    VAR_ROOTS.some((v) => f === v)
  );
};

/** Linux's own temp root: a top-level dir, yet the one every shell command may write. */
const LINUX_TEMP_ROOT = "/tmp";

/**
 * Whether a temp root is refused as `root`. Linux's `/tmp` is a top-level dir, so `isRootLike`
 * alone refused it, and with it every sandboxed policy on a Linux host (the cloud host's Docker
 * smoke, 2026-12-15). macOS's `/tmp` resolves to `/private/tmp` and never met this. Only `/tmp`
 * itself is waived: `/`, another top-level dir or a `TMPDIR` set to one stay refused.
 */
export const tempRootIsRootLike = (path: string): boolean => path !== LINUX_TEMP_ROOT && isRootLike(path);

/**
 * Ruling R9-7c: every absolute directory on the PATH the server's children run with
 * (`login-path.ts` `childPathDirs`: the start PATH merged with the owner's login-shell PATH once
 * that is resolved, the same value the `claude` child and terminals get, so a Finder-launched app
 * protects the owner's Homebrew and tool dirs too). A binary planted there runs unsandboxed
 * later, so no write root may be one, contain one or sit inside one. Read per check. A PATH dir
 * that already lies under a temp root is left out: the temp roots are writable by design (R6), and
 * refusing them would refuse every turn. A server whose PATH holds a project's
 * `node_modules/.bin` refuses turns whose cwd contains that dir.
 */
const childPathDirsChecked = (): string[] =>
  childPathDirs().filter((dir) => dir !== "" && sandboxPathShapeIssue(dir) === null);

/** `path` is `root` or inside it. */
const atOrUnder = (path: string, root: string): boolean => {
  const p = fold(path);
  const r = fold(root);
  return r !== ROOT && (p === r || p.startsWith(`${r}${SEP}`));
};

/** `path` is `child` or one of its ancestors. */
const atOrAbove = (path: string, child: string): boolean => {
  const p = fold(path);
  const c = fold(child);
  return p === ROOT || c === p || c.startsWith(`${p}${SEP}`);
};

const depth = (path: string): number => path.split(SEP).filter((s) => s !== "").length;

const dedupe = (paths: ReadonlyArray<string>): string[] => [...new Set(paths)];

/**
 * Computer use (review round 4): "Aftermath Computer Use.app", which alone holds Screen Recording
 * and Accessibility. A sandboxed command may not read it (so it cannot run it, or copy it); only the
 * Aftermath server starts it. Set once at boot (`setComputerUseBundle`); null: none on this Mac.
 */
let computerUseBundle: string | null = null;
export const setComputerUseBundle = (path: string | null): void => {
  computerUseBundle = path;
};
export const computerUseBundleDenied = (): string | null => computerUseBundle;

/**
 * A headless server's secrets folder (Cloud 1, `AFTERMATH_SECRETS_DIR`): it may lie outside the
 * data dir (a Docker secret under /run/secrets), so it is denied as a root of its own: no agent
 * command or test suite reads the token, the data key or the account token. Set once at boot.
 */
let secretsRoot: string | null = null;
export const setSecretsRoot = (path: string | null): void => {
  secretsRoot = path;
};

/** Each path and, when it differs, its realpath: a symlinked spelling never slips past a check. */
const withRealpaths = (paths: ReadonlyArray<string>): string[] =>
  paths.flatMap((p) => {
    const real = realpathOrSelf(p);
    return real === p ? [p] : [p, real];
  });

/** The homes no write root may be at or above: `home` and the OS account's home, both spellings. */
const protectedHomes = (home: string): string[] => {
  const account = accountHome();
  return dedupe(withRealpaths(account === null ? [home] : [home, account]));
};

/**
 * The credential roots, both spellings each: `~/.claude`, `~/.claude.json`, `~/.codex` and `~/.gemini` of
 * `home` and of the OS account's home, every account config dir, the data dir (`forbiddenRoots`).
 */
const credentialRoots = (home: string, forbiddenRoots: ReadonlyArray<string>): string[] => {
  const account = accountHome();
  const homes = account === null || account === home ? [home] : [home, account];
  return dedupe(
    withRealpaths([
      ...homes.flatMap((h) => [join(h, CLAUDE_DIR), join(h, CLAUDE_STATE_FILE), join(h, CODEX_DIR), join(h, GEMINI_DIR)]),
      ...forbiddenRoots,
    ]),
  );
};

type WriteRootIssue = Exclude<SandboxPathIssue, "duplicate">;

/**
 * Coordinator ruling R9-7: persistence and credential locations under a home (`$HOME` and the OS
 * account's), never a write root, whether a root is one of them, contains one or sits inside one.
 */
export const PROTECTED_HOME_DIRS = [
  "Library/LaunchAgents",
  "Library/Application Support/com.apple.backgroundtaskmanagementagent",
  // Linux's own: what a login starts, and what an app's icon runs.
  ".config/autostart",
  ".config/systemd",
  ".config/environment.d",
  ".local/share/systemd",
  ".local/share/applications",
  ".ssh",
  ".gnupg",
  ".aws",
  ".config/gcloud",
  ".docker",
  ".kube",
  // R9-7b: shell, git and tool files that run (or configure what runs) outside the sandbox.
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".zlogin",
  ".zlogout",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
  ".gitconfig",
  ".config/git",
  ".config/fish",
  ".local/bin",
  // Claude Code's native install: the app runs it when it is newer than its own (`newerOwnClaude`).
  ".local/share/claude",
  ".npmrc",
  ".netrc",
] as const;
/**
 * C0 §2 "Reads": credential locations under a home (`$HOME` and the OS account's) that a
 * sandboxed command may not read, beside every account config dir and the data dir. Passed to the
 * SDK sandbox as `filesystem.denyRead` (spike on card C0-8: the CLI's seatbelt honours it for Bash).
 */
export const READ_DENIED_HOME_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".config/gh",
  ".netrc",
  ".npmrc",
  ".docker/config.json",
  "Library/Keychains",
  CLAUDE_STATE_FILE,
  CODEX_DIR,
  GEMINI_DIR,
  ...MORE_AGENT_SECRET_PATHS,
] as const;

/**
 * Cloud 1: credentials that macOS keeps in the Keychain but Linux keeps in plain files. On Linux
 * the CLI's login is `~/.claude/.credentials.json` (the default account's config dir is not read
 * denied as a whole: its skills and plugins are read), and git's `store` helper writes
 * `~/.git-credentials`. The desktop's keyrings are files too. Every other account config dir is read denied whole already.
 */
export const LINUX_READ_DENIED_HOME_PATHS = [`${CLAUDE_DIR}/.credentials.json`, ".git-credentials", ".config/git/credentials", ".local/share/keyrings", ".local/share/kwalletd"] as const;

/** `READ_DENIED_HOME_PATHS`, plus the Linux credential files on Linux; macOS is unchanged. */
export const readDeniedHomePathsFor = (platform: NodeJS.Platform): ReadonlyArray<string> =>
  platform === "linux" ? [...READ_DENIED_HOME_PATHS, ...LINUX_READ_DENIED_HOME_PATHS] : READ_DENIED_HOME_PATHS;

/**
 * The folders of the turn's own account config dir (`CLAUDE_CONFIG_DIR`) a sandboxed Bash must
 * still read. They sit inside a `denyRead` account config dir, so they are re-allowed
 * (`allowRead`). None holds a credential (those are the config dir's own files, which stay denied):
 * - `shell-snapshots`, `session-env`: the CLI runs them in every Bash command; unreadable, every
 *   sandboxed Bash command would fail;
 * - `skills`, `plugins`: the account's installed skills and plugins, whose scripts the agent runs.
 * The account's `projects` folder is re-allowed only for this project (`projectFolderReads`).
 */
export const TURN_CONFIG_READ_DIRS = ["shell-snapshots", "session-env", "skills", "plugins"] as const;

/** The CLI's per-project folder under `<config>/projects` (oversized tool output, transcripts). */
const CLI_PROJECTS_DIR = "projects";
/** The CLI cuts a project folder name longer than this and adds a hash suffix (0.3.332: `ele=200`). */
const CLI_PROJECT_NAME_MAX = 200;
/** The CLI's project folder name for a path (0.3.332 `w`/`eU`): every non-alphanumeric is `-`. */
export const cliProjectFolderName = (path: string): string => path.replace(/[^a-zA-Z0-9]/g, "-");

/**
 * The turn account's `projects/<folder>` dirs of this project only, not its other projects'
 * transcripts: the CLI saves a tool output too large to show under
 * `projects/<folder>/<session>/tool-results` and tells the agent to read it from there. The folder
 * is named after the cwd, or (the CLI may override it) the project root: every spelling of both is
 * re-allowed. A name over `CLI_PROJECT_NAME_MAX` gets a hash suffix we do not reproduce, so then
 * the whole `projects` dir is re-allowed instead (tool output must stay readable).
 */
const projectFolderReads = (configDir: string, paths: ReadonlyArray<string>): string[] => {
  const names = dedupe(withRealpaths(paths).map(cliProjectFolderName));
  // Both spellings of each, as every other entry: the seatbelt matches the real path, and a config
  // dir under `/var/folders` is `/private/var/folders` to it.
  if (names.some((name) => name.length > CLI_PROJECT_NAME_MAX)) return withRealpaths([join(configDir, CLI_PROJECTS_DIR)]);
  return withRealpaths(names.map((name) => join(configDir, CLI_PROJECTS_DIR, name)));
};

/** R9-7: the system-wide persistence locations, likewise. */
export const PROTECTED_SYSTEM_DIRS = ["/Library/LaunchAgents", "/Library/LaunchDaemons"] as const;

/** The R9-7c PATH dirs, both spellings each, without those already under a temp root. */
const pathDirs = (): string[] => {
  const temps = TEMP_WRITE_DIRS.map(realpathOrSelf);
  return dedupe(withRealpaths(childPathDirsChecked())).filter((dir) => !temps.some((t) => atOrUnder(dir, t)));
};

/** `path` is, contains or sits inside one of `dirs` (the R9-7c PATH dirs). */
const touchesAny = (path: string, dirs: ReadonlyArray<string>): boolean =>
  dirs.some((dir) => atOrAbove(path, dir) || atOrUnder(path, dir));

/** Every R9-7 location for these homes, both spellings each. */
const protectedLocations = (homes: ReadonlyArray<string>): string[] =>
  dedupe(
    withRealpaths([
      ...homes.flatMap((h) => PROTECTED_HOME_DIRS.map((rel) => join(h, rel))),
      ...PROTECTED_SYSTEM_DIRS,
    ]),
  );

/**
 * The checks every write root gets, on its own spelling and its realpath: `/` or a top-level dir
 * (`root`); at or above a protected home (`home`: `~/Library/LaunchAgents` and every dotfile would
 * open); at, above or inside an R9-7 persistence/credential location (`protected`); at, above or
 * inside an R9-7c PATH dir (`on-path`); at or under a credential root (`claude-dir`).
 */
const writeRootIssue = (
  path: string,
  homes: ReadonlyArray<string>,
  roots: ReadonlyArray<string>,
  guarded: ReadonlyArray<string> = protectedLocations(homes),
  binDirs: ReadonlyArray<string> = pathDirs(),
): WriteRootIssue | null => {
  const spellings = withRealpaths([path]);
  if (spellings.some(isRootLike)) return "root";
  if (spellings.some((p) => homes.some((h) => atOrAbove(p, h)))) return "home";
  if (spellings.some((p) => touchesAny(p, guarded))) return "protected";
  // R9-7c (review P9-M2: its own reason, so Settings can say which rule refused the path).
  if (spellings.some((p) => touchesAny(p, binDirs))) return "on-path";
  if (spellings.some((p) => roots.some((r) => atOrUnder(p, r)))) return "claude-dir";
  return null;
};

const PROJECT_CLAUDE_NAMES: ReadonlySet<string> = new Set(PROJECT_CLAUDE_DENIED.map(fold));

/** `path` runs through a `PROJECT_CLAUDE_DENIED` name (case-folded): it is or lies inside one. */
const inProjectClaudeConfig = (path: string): boolean =>
  fold(path)
    .split(SEP)
    .some((segment) => PROJECT_CLAUDE_NAMES.has(segment));

/**
 * C0 §1: rule-file basenames, matched at any depth (case-folded). The risk policy
 * (`RISK_POLICY_FILE`, 2026-12-12) is one: it decides how much review a change gets. AFT-594: the
 * merge environment (`MERGE_ENVIRONMENT_FILE`) too: it decides which packages' tests the merge
 * check never runs.
 */
const RULE_FILE_NAMES: ReadonlySet<string> = new Set([
  "claude.md",
  "claude.local.md",
  "agents.md",
  fold(RISK_POLICY_FILE),
  fold(MERGE_ENVIRONMENT_FILE),
  fold(WORKFLOW_CONFIG_FILE),
]);

/**
 * C0 §1: a path (relative to a worktree or project root, `/`-separated as git spells it) that is a
 * rule file: inside a `.claude` directory or a `.mcp.json` at any depth, a `CLAUDE.md`,
 * `CLAUDE.local.md`, `AGENTS.md`, `.aftermath-risk.json` or `aftermath.merge.json` at any depth, or under `.github/workflows`. Case-folded, as on
 * a case-insensitive volume `.Claude/x` and `claude.md` are the same files. The one predicate
 * `chat/`, `sandbox/` and `kanban/` share.
 */
export const isRuleFile = (relPath: string): boolean => {
  const segments = fold(relPath)
    .split(/[\\/]+/)
    .filter((s) => s !== "" && s !== ".");
  if (segments.length === 0) return false;
  if (segments.some((s) => PROJECT_CLAUDE_NAMES.has(s))) return true;
  if (RULE_FILE_NAMES.has(segments[segments.length - 1]!)) return true;
  return segments.some((s, i) => s === ".github" && segments[i + 1] === "workflows");
};

/**
 * The owner's extra write paths without any that is, or lies inside, a `.claude` directory or a
 * `.mcp.json` (an entry saved before `validateExtraWritePath` refused them): the Auto-mode
 * approval gate's writable roots skip such an entry, so a write there still asks.
 */
export const withoutProjectClaudeConfig = (paths: ReadonlyArray<string>): string[] =>
  paths.filter((path) => !withRealpaths([path]).some(inProjectClaudeConfig));

/**
 * One owner extra write path, refused in this order: a bad shape (`empty`, `not-normalised` for
 * surrounding whitespace or `.`/`..` segments, `relative`); `/` or a top-level dir; the home dir
 * or an ancestor of it; an R9-7 location (`protected`) or R9-7c PATH dir (`on-path`) it is,
 * holds or sits in; anything at or under `~/.claude`, `~/.claude.json`, an account config dir
 * or the data dir (`forbiddenRoots`), by its own spelling or its realpath, or that is or lies
 * inside any `.claude` directory or `.mcp.json` (case-folded: `claude-dir`); over
 * `SANDBOX_PATH_MAX` bytes (`too-long`). `duplicate` is the settings service's own check.
 */
export const validateExtraWritePath = (
  path: string,
  home: string,
  forbiddenRoots: ReadonlyArray<string>,
): "ok" | WriteRootIssue => {
  const shape = sandboxPathShapeIssue(path);
  if (shape !== null && shape !== "too-long") return shape;
  const issue = writeRootIssue(path, protectedHomes(home), credentialRoots(home, forbiddenRoots));
  if (issue !== null) return issue;
  // Any project's Claude config: a path that is, or lies inside, a `.claude` dir or `.mcp.json`.
  if (withRealpaths([path]).some(inProjectClaudeConfig)) return "claude-dir";
  if (shape === "too-long") return "too-long";
  return "ok";
};

export interface SandboxPolicyInput {
  /** Nothing may be written, so no folder has to be a sound write root (a bot in a project whose own `node_modules/.bin` is on the PATH). */
  readonly readOnly?: boolean;
  /** The thread's cwd as `realpathCached` returns it (the worktree for a card thread). */
  readonly cwd: string;
  /**
   * AFT-615: whether `cwd` may hold unix sockets the sandbox connects to: true only when the
   * caller knows from its own records that `cwd` is a worktree the app made (a card's or a
   * worktree chat's row, a harness check in a card worktree, a runner's worktree). Never decided
   * from a file in `cwd` (the sandboxed agent could plant a `.git` file there). Absent: false, so
   * the owner's own checkout, where unsandboxed processes listen (git's fsmonitor daemon under
   * `.git`, a dev server's control socket), is never a socket dir.
   */
  readonly cwdSockets?: boolean;
  /** A worktree thread's git common dir, resolved from the WORKTREE (not the root); else null. */
  readonly worktreeGitCommonDir: string | null;
  /** The thread's worktrees in the project's other repositories, each with that repository's git dir: as writable as the cwd. */
  readonly folders?: ReadonlyArray<{ readonly path: string; readonly gitDir: string }>;
  /** Phase 6's `excludedFor`: a root thread's `<root>/.aftermath`. */
  readonly excluded: ReadonlyArray<string>;
  readonly prefs: SandboxPrefs;
  readonly home: string;
  /** R9-1: every account config dir (`AccountService.configDirs()`), denied whatever else allows. */
  readonly accountConfigDirs: ReadonlyArray<string>;
  /** R9-1: the Aftermath data dir, denied likewise. */
  readonly dataDir: string;
  /**
   * The turn's own account config dir (its `CLAUDE_CONFIG_DIR`), or null for the default account
   * (`~/.claude`, which `denyRead` does not hold): its `TURN_CONFIG_READ_DIRS` are re-allowed.
   */
  readonly turnConfigDir: string | null;
  /**
   * The turn's thread: its attachment folder (`<dataDir>/attachments/<threadId>`) is re-allowed
   * for reads, and no other part of the attachments dir. Null outside a thread (harness checks).
   */
  readonly threadId: string | null;
  /**
   * Review P9-I2: the project roots whose `PROJECT_CLAUDE_DENIED` files are denied (the project
   * root and every worktree of the project); the cwd is always added.
   */
  readonly projectRoots: ReadonlyArray<string>;
}

/** Which policy entry failed its turn-time check (R9-3), and why. */
export interface SandboxPolicyIssue {
  readonly list: "allowWrite" | "denyWrite" | "denyRead" | "allowRead" | "allowUnixSockets";
  readonly index: number;
  readonly issue: SandboxPathIssue;
}

export type SandboxPolicyResult =
  | { readonly ok: true; readonly policy: SandboxPolicy }
  | { readonly ok: false; readonly issue: SandboxPolicyIssue };

/**
 * The policy for one sandboxed turn:
 * - `allowWrite`: the cwd, the worktree's git common dir, the temp roots' realpaths, the caches
 *   under `home`, then the owner's extra paths; de-duplicated, order kept.
 * - `denyWrite`: `excluded`, then `~/.claude`, `~/.claude.json`, every account config dir and the
 *   data dir (R9-1: a writable config lets a command plant hooks or MCP servers that run
 *   unsandboxed next turn), then `PROJECT_CLAUDE_DENIED`, `TOP_LEVEL_RULE_FILES` (C0 §1) and
 *   `TOP_LEVEL_TOOL_CONFIG` under the cwd and every project root (review P9-I2), each with its realpath when that differs.
 * - `denyRead` (C0 §2 "Reads"): `READ_DENIED_HOME_PATHS` under `home` and the OS account's home,
 *   every account config dir and the data dir, each with its realpath when that differs.
 * - `allowRead`: re-opened inside `denyRead`: the turn's own `TURN_CONFIG_READ_DIRS` (the CLI runs
 *   them in every Bash command) and the thread's own `<dataDir>/attachments/<threadId>` (an
 *   attachment not inlined reaches the agent only as a path there, for its tools), each with its
 *   realpath when that differs; then this
 *   project's folders in the turn account's `projects` (`projectFolderReads`).
 *
 * Every entry is checked again here, every turn, uncached except the cwd (R9-3). A failure is
 * returned, never dropped or passed: the caller ends the turn as `sandbox-unavailable`.
 */
export const sandboxPolicyFor = (input: SandboxPolicyInput): SandboxPolicyResult => {
  const forbidden = [...input.accountConfigDirs, input.dataDir, ...(secretsRoot === null ? [] : [secretsRoot])];
  const roots = credentialRoots(input.home, forbidden);
  const homes = protectedHomes(input.home);
  const account = accountHome();
  const tempRoots = TEMP_WRITE_DIRS.map(realpathOrSelf);
  const binDirs = pathDirs();
  const guarded = protectedLocations(homes);
  // R9-7c vs R6: a cache dir that is, holds or sits in a startup PATH dir (pnpm's global bin is
  // `~/Library/pnpm`, PNPM_HOME) is not offered as a write root at all: a planted binary there
  // would run unsandboxed. It is the app's own default, not an owner entry, so leaving it out
  // drops nothing the owner asked for (R9-3 still refuses any owner path that does this).
  const caches = CACHE_WRITE_DIRS.map((dir) => join(input.home, dir)).filter(
    (dir) => !withRealpaths([dir]).some((p) => touchesAny(p, binDirs)),
  );
  // The one named exception (coordinator ruling): pnpm's content-addressed store, offered only
  // when its parent `~/Library/pnpm` was left out above, by its real path.
  const pnpmParent = join(input.home, PNPM_HOME_DIR);
  const pnpmStore =
    caches.includes(pnpmParent) ? null : realpathOrSelf(join(input.home, PNPM_STORE_EXCEPTION));
  const allowWrite = input.readOnly === true ? [] : dedupe([
    input.cwd,
    ...(input.worktreeGitCommonDir === null ? [] : [input.worktreeGitCommonDir]),
    ...(input.folders ?? []).flatMap((f) => [f.path, f.gitDir]),
    ...tempRoots,
    ...caches,
    ...(pnpmStore === null ? [] : [pnpmStore]),
    ...input.prefs.extraWritePaths,
  ]);
  const projectClaude = dedupe([input.cwd, ...input.projectRoots]).flatMap((root) =>
    [...PROJECT_CLAUDE_DENIED, ...TOP_LEVEL_RULE_FILES, ...TOP_LEVEL_TOOL_CONFIG].map((rel) => join(root, rel)),
  );
  const denyWrite = dedupe([...withRealpaths(input.excluded), ...roots, ...withRealpaths([...CACHE_PROGRAM_DIRS.map((rel) => join(input.home, rel)), ...projectClaude])]);
  const readHomes = account === null || account === input.home ? [input.home] : [input.home, account];
  const denyRead = dedupe(
    withRealpaths([
      ...readHomes.flatMap((h) => readDeniedHomePathsFor(process.platform).map((rel) => join(h, rel))),
      ...forbidden,
      ...(computerUseBundle === null ? [] : [computerUseBundle]),
    ]),
  );
  const turnDir = input.turnConfigDir;
  // Only this thread's own attachment folder, never the attachments dir itself: since any file
  // attaches (2026-12-10) the store may hold a `.env` attached in another project's chat. The
  // folder is allowed up front: this turn's own files are moved into it by `bindForTurn`, after
  // the policy is built (it need not exist yet). Pending uploads (flat in the dir) and every other
  // thread's folder stay under the data dir's `denyRead`, and the dir cannot be listed.
  const attachmentFolder = input.threadId === null ? null : attachmentThreadFolder(input.threadId);
  const allowRead = dedupe([
    ...withRealpaths([
      ...(turnDir === null ? [] : TURN_CONFIG_READ_DIRS.map((rel) => join(turnDir, rel))),
      ...(attachmentFolder === null ? [] : [join(input.dataDir, ATTACHMENTS_DIR, attachmentFolder)]),
    ]),
    ...(turnDir === null ? [] : projectFolderReads(turnDir, [input.cwd, ...input.projectRoots])),
  ]);

  const tempSet = new Set<string>(tempRoots);
  const ownerEntries = new Set<string>(input.prefs.extraWritePaths);
  // Resolved once per policy (still every turn, R9-3), only when a temp root is checked.
  let realHomeChecks: { realHomes: string[]; realGuarded: string[] } | undefined;
  const realHomeChecksOnce = () => {
    if (realHomeChecks === undefined) {
      const realHomes = account === null ? [] : withRealpaths([account]);
      realHomeChecks = { realHomes, realGuarded: protectedLocations(realHomes) };
    }
    return realHomeChecks;
  };
  const entryIssue = (path: string): SandboxPathIssue | null => {
    const shape = sandboxPathShapeIssue(path);
    if (shape !== null) return shape;
    if (tempSet.has(path)) {
      // A temp root may hold a test's scratch HOME, so only the OS account's real home counts
      // here: a temp root at or above it would open the owner's home, and one under it (a
      // TMPDIR inside ~/Library, say) would open part of it.
      const { realHomes, realGuarded } = realHomeChecksOnce();
      const spellings = withRealpaths([path]);
      if (spellings.some(tempRootIsRootLike)) return "root";
      if (spellings.some((p) => realHomes.some((h) => atOrAbove(p, h) || atOrUnder(p, h)))) {
        return "home";
      }
      // R9-7 for temp roots too: the system locations and the real home's own.
      if (spellings.some((p) => touchesAny(p, realGuarded))) return "protected";
      // R9-7c: PATH dirs under a temp root are left out of `binDirs`, so only a temp root that
      // sits in (or holds) a PATH dir elsewhere is refused here.
      if (spellings.some((p) => touchesAny(p, binDirs))) return "on-path";
      return spellings.some((p) => roots.some((r) => atOrUnder(p, r))) ? "claude-dir" : null;
    }
    if (pnpmStore !== null && fold(path) === fold(pnpmStore)) {
      // The store sits inside the PATH dir `~/Library/pnpm` by design: only the PATH dirs that
      // are its ancestors are waived for it. It is refused if it is a PATH dir or holds one, and
      // every other check applies unchanged.
      const waived = binDirs.filter((dir) => !(atOrAbove(dir, path) && fold(dir) !== fold(path)));
      return writeRootIssue(path, homes, roots, guarded, waived);
    }
    // An owner entry saved before `validateExtraWritePath` refused project Claude config.
    if (ownerEntries.has(path) && withRealpaths([path]).some(inProjectClaudeConfig)) return "claude-dir";
    return writeRootIssue(path, homes, roots, guarded, binDirs);
  };
  for (const [index, path] of allowWrite.entries()) {
    const issue = entryIssue(path);
    if (issue !== null) return { ok: false, issue: { list: "allowWrite", index, issue } };
  }
  for (const [index, path] of denyWrite.entries()) {
    const shape = sandboxPathShapeIssue(path);
    if (shape !== null) return { ok: false, issue: { list: "denyWrite", index, issue: shape } };
  }
  for (const [list, paths] of [
    ["denyRead", denyRead],
    ["allowRead", allowRead],
  ] as const) {
    for (const [index, path] of paths.entries()) {
      const shape = sandboxPathShapeIssue(path);
      if (shape !== null) return { ok: false, issue: { list, index, issue: shape } };
    }
  }
  const allowUnixSockets = unixSocketDirsFor(process.platform, input.cwd, allowWrite, undefined, input.cwdSockets === true);
  for (const [index, path] of allowUnixSockets.entries()) {
    const shape = sandboxPathShapeIssue(path);
    if (shape !== null) return { ok: false, issue: { list: "allowUnixSockets", index, issue: shape } };
  }
  return {
    ok: true,
    policy: { allowWrite, denyWrite, denyRead, allowRead, ...(allowUnixSockets.length === 0 ? {} : { allowUnixSockets }) },
  };
};

/**
 * AFT-597: the dirs a sandboxed card command may bind and connect unix sockets under. Without any,
 * a project's own test tooling could not start: tsx's IPC pipe (`$TMPDIR/tsx-<uid>/<pid>.pipe`)
 * failed with EPERM, so a Rovenue card reached Review with a test never run.
 *
 * Security reasoning (a unix socket is a door to whatever process listens on it, and that process
 * runs outside the sandbox):
 * - Only the worktree (`cwd`, when the caller knows it is one the app made: `cwdSockets`, see
 *   `SandboxPolicyInput`) and the Claude CLI's own sandbox temp dir, the `TMPDIR` of every
 *   sandboxed Bash command. A socket there is one a sandboxed command made (or the project's own
 *   tooling, inside the card's own worktree), so connecting reaches nothing the sandbox did not
 *   start. The CLI's temp dir is shared by every sandboxed session of this OS user: a card can
 *   reach another sandboxed run's socket there, which is no more than that run's sandbox.
 * - Not the temp roots whole: `/private/tmp` holds launchd's ssh-agent socket
 *   (`com.apple.launchd.*\/Listeners`: signing with the owner's keys) and tmux's server socket
 *   (`tmux-<uid>/default`: a shell outside the sandbox); the OS temp dir (`/var/folders/…/T`) holds
 *   other apps' IPC sockets (editors, language servers).
 * - Never `docker.sock` (`/var/run`, `~/.docker/run`): the Docker daemon starts containers that can
 *   mount the owner's home, a full way out. Docker work runs in the Test stage instead.
 * - A symlink planted in an allowed dir does not widen this: XNU checks a unix-socket bind/connect
 *   on the socket's vnode, so the rule matches the socket's real path. A hardlink cannot be
 *   planted either: the sandbox refuses `link` from a file outside its write roots (measured on a
 *   card run: `ln ~/.docker/run/docker.sock $TMPDIR/x` is EPERM).
 * - Each entry sits inside an `allowWrite` entry as spelled (`insideWriteRoot`, the adapter's own
 *   `policyIsSound` rule: the two must agree, or every turn ends sandbox-unavailable), so this
 *   never opens a dir the sandbox could not already write; an entry outside them is left out. A
 *   cwd reached through a symlink is offered as spelled only (its real path is under no write
 *   root as spelled): the CLI resolves each entry for its seatbelt, and the suite profile adds
 *   the real paths itself (`seatbeltProfile`).
 * - macOS only: on Linux the sandbox cannot filter sockets by path, so none is offered there.
 */
export const unixSocketDirsFor = (
  platform: NodeJS.Platform,
  cwd: string,
  allowWrite: ReadonlyArray<string>,
  uid: number = userInfo().uid,
  cwdSockets = false,
): string[] => {
  const cliTemp = cliSandboxTempDirFor(platform, uid);
  if (cliTemp === null) return [];
  const cwdDirs = cwdSockets ? withRealpaths([cwd]) : [];
  return dedupe([...cwdDirs, cliTemp]).filter((dir) => insideWriteRoot(dir, allowWrite));
};
