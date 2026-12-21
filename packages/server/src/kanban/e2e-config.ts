import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import {
  BOARD_APP_START_COMMAND_KEY_PREFIX,
  BOARD_APP_URL_KEY_PREFIX,
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_E2E_FOLDER_KEY_PREFIX,
  BOARD_MAIN_BATCH_HOURS_KEY_PREFIX,
  BOARD_SUITE_UNSANDBOXED_KEY_PREFIX,
  BOARD_TEST_TIMEOUT_KEY,
  BOARD_WORKTREE_SETUP_KEY_PREFIX,
  BOARD_WORKTREE_FILES_KEY_PREFIX,
  BOARD_SERVICES_KEY_PREFIX,
  BOARD_QUARANTINE_RELEASE_KEY_PREFIX,
  BOARD_FLAKY_REPEAT_KEY_PREFIX,
  FLAKY_REPEAT_DEFAULT,
  FLAKY_REPEAT_MAX,
  FLAKY_REPEAT_MIN,
  QUARANTINE_RELEASE_AFTER_DEFAULT,
  QUARANTINE_RELEASE_AFTER_MAX,
  QUARANTINE_RELEASE_AFTER_MIN,
  BOARD_TEST_TURN_KEY_PREFIX,
  BOARD_REQUIRE_E2E_KEY_PREFIX,
  BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX,
  BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX,
  E2E_CONFIG_FILE_NAMES,
  type E2eScript,
  E2E_TELEMETRY_ENV,
  MAIN_BATCH_HOURS_DEFAULT,
  MAIN_BATCH_HOURS_MAX,
  MAIN_BATCH_HOURS_MIN,
  TEST_TIMEOUT_MIN_DEFAULT,
  TEST_TIMEOUT_MIN_MAX,
  TEST_TIMEOUT_MIN_MIN,
  TEST_TURN_DEFAULT,
  TEST_TURN_MODES,
  type TestTurnMode,
  type TurnMcpServer,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Settings from "../db/settings.js";

/*
 * Where a project's e2e setup is and how Aftermath runs it (verified against e2e 0.25.0, the
 * newest stable on npm on 2026-11-30):
 * - config: `e2e run` and `e2e mcp` load "the nearest e2e.config.ts, .mts, .js, or .mjs"; a
 *   project root holding none of them has no e2e setup (unless the owner set an E2E command);
 * - suite: `e2e run` (subcommand from `e2e --help`), always writing the machine-readable
 *   `<output>/report.json` (`report-1` schema, "whatever the reporters are"); `--output` must
 *   name a directory inside the project root, so it is relative to the worktree;
 * - MCP: `e2e mcp [--config <path>]`, stdio;
 * - telemetry: `E2E_TELEMETRY_DISABLED=1` (also stops the update check) on every child.
 *
 * Default command: the project's own installed `e2e` (`node_modules/.bin/e2e`, what any package
 * manager's exec runs), else the package manager's exec picked by lockfile. Logs never name a
 * path or a command.
 */

export const E2E_CONFIG_FILES = E2E_CONFIG_FILE_NAMES;
/** The project's installed CLI, relative to its root. */
export const LOCAL_E2E_BIN = join("node_modules", ".bin", "e2e");
/** The run subcommand (`e2e run --help`). */
export const E2E_RUN_SUBCOMMAND = "run";
export const E2E_MCP_SUBCOMMAND = "mcp";
/** Ruling K-R13: `e2e doctor --json` names each web target's browser (doctor-1 schema). */
export const E2E_DOCTOR_ARGS = ["doctor", "--json"] as const;

/**
 * Lockfile → the package manager's exec of a bin, in lookup order; npm (no lockfile) last. Also the
 * project profile's package manager detection (`detectPackageManager`, AFT-562).
 */
export const PACKAGE_MANAGERS: ReadonlyArray<{
  readonly name: "pnpm" | "yarn" | "bun";
  readonly lockfiles: ReadonlyArray<string>;
  readonly exec: ReadonlyArray<string>;
}> = [
  { name: "pnpm", lockfiles: ["pnpm-lock.yaml"], exec: ["pnpm", "exec", "e2e"] },
  { name: "yarn", lockfiles: ["yarn.lock"], exec: ["yarn", "e2e"] },
  { name: "bun", lockfiles: ["bun.lock", "bun.lockb"], exec: ["bun", "x", "e2e"] },
];
/** npm's lockfiles (npm is also the answer with none). */
export const NPM_LOCKFILES: ReadonlyArray<string> = ["package-lock.json", "npm-shrinkwrap.json"];

/**
 * The package manager of `dir` by its lockfile (the same lookup order as `e2eArgv`), and the
 * lockfile found (null: none, npm).
 */
export const detectPackageManager = (dir: string) =>
  Effect.gen(function* () {
    for (const pm of PACKAGE_MANAGERS) {
      for (const lockfile of pm.lockfiles) if (yield* isFile(join(dir, lockfile))) return { name: pm.name, lockfile } as const;
    }
    for (const lockfile of NPM_LOCKFILES) if (yield* isFile(join(dir, lockfile))) return { name: "npm", lockfile } as const;
    return { name: "npm", lockfile: null } as const;
  });
/** npm's exec; `--no` never installs a package that is not there. */
const NPM_EXEC: ReadonlyArray<string> = ["npm", "exec", "--no", "--", "e2e"];

const isFile = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (s) => s.isFile(),
      () => false,
    ),
  );

/** The e2e config file at `dir`'s root (its file name), or null. */
export const detectConfig = (dir: string) =>
  Effect.gen(function* () {
    for (const name of E2E_CONFIG_FILES) if (yield* isFile(join(dir, name))) return name;
    return null;
  });

// ---------------------------------------------------------------- package.json scripts (AFT-563)

/** An e2e script name: `e2e`, `e2e:*`, `test:e2e`, `test:e2e:*`. */
export const isE2eScriptName = (name: string): boolean => /^(?:test:)?e2e(?::.+)?$/.test(name);

/** How the project's package manager (by the lockfile at `root`) runs a script. npm needs `--` so `--output` reaches it. */
const runScript = (pm: "pnpm" | "yarn" | "bun" | "npm", script: string): string =>
  pm === "npm" ? `npm run ${shellQuote(script)} --` : `${pm} run ${shellQuote(script)}`;

/**
 * AFT-599: how discovery reads a project: the files of a folder on disk, or of a commit (the
 * card's base: a card cannot switch its own Test off by removing the project's e2e script). Paths
 * are relative to the project root, with `/` separators.
 */
interface ProjectFiles {
  /** A file's text, or null when it is not there (or unreadable). */
  readonly text: (rel: string) => Promise<string | null>;
  /** The names of the folders directly inside `rel` (`""`: the root). */
  readonly dirs: (rel: string) => Promise<string[]>;
}

const diskFiles = (root: string): ProjectFiles => ({
  text: async (rel) => {
    try {
      const path = join(root, rel);
      if (!(await stat(path)).isFile()) return null;
      return await readFile(path, "utf8");
    } catch {
      return null;
    }
  },
  dirs: async (rel) => {
    const entries = await readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  },
});

const GIT_READ_TIMEOUT_MS = 10_000;
const GIT_READ_MAX_BYTES = 4 * 1024 * 1024;
const gitOut = (repo: string, args: readonly string[]): Promise<string | null> =>
  new Promise((done) => {
    execFile("git", [...args], { cwd: repo, timeout: GIT_READ_TIMEOUT_MS, maxBuffer: GIT_READ_MAX_BYTES }, (error, stdout) =>
      done(error === null ? String(stdout) : null),
    );
  });
const gitPath = (rel: string) => rel.split(sep).join("/");

/** The files of commit `sha` in the repository at `repo` (read-only git). */
const commitFiles = (repo: string, sha: string): ProjectFiles => ({
  text: (rel) => gitOut(repo, ["show", `${sha}:${gitPath(rel)}`]),
  dirs: async (rel) => {
    // `<sha>:<path>` is that folder's tree (`<sha>:` the root's); `-d` lists its trees only.
    const out = await gitOut(repo, ["ls-tree", "-d", "--name-only", `${sha}:${gitPath(rel)}`]);
    return out === null ? [] : out.split("\n").filter((l) => l !== "");
  },
});

const readJson = async (files: ProjectFiles, rel: string): Promise<Record<string, unknown> | null> => {
  const text = await files.text(rel);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

/** The workspace patterns of a project: package.json `workspaces` (array or `{ packages }`) and pnpm-workspace.yaml `packages`. */
const workspacePatterns = async (files: ProjectFiles, pkg: Record<string, unknown> | null): Promise<string[]> => {
  const out: string[] = [];
  const ws = pkg?.["workspaces"];
  const list = Array.isArray(ws) ? ws : typeof ws === "object" && ws !== null ? (ws as Record<string, unknown>)["packages"] : undefined;
  if (Array.isArray(list)) for (const p of list) if (typeof p === "string") out.push(p);
  const yaml = (await files.text("pnpm-workspace.yaml")) ?? "";
  let inPackages = false;
  for (const raw of yaml.split("\n")) {
    const line = raw.replace(/#.*$/, "");
    if (/^\S/.test(line)) inPackages = /^packages\s*:/.test(line);
    else if (inPackages) {
      const m = /^\s+-\s*['"]?([^'"]+?)['"]?\s*$/.exec(line);
      if (m?.[1] !== undefined) out.push(m[1]);
    }
  }
  return out;
};

const SKIPPED_DIRS = new Set(["node_modules", ".git", ".aftermath"]);
const segmentRegex = (segment: string) =>
  new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*").replaceAll("?", "[^/]")}$`);

/** The folders (relative to the root) a workspace pattern names: `*` within a segment, `**` for any depth (at most 4). */
const expandPattern = async (files: ProjectFiles, pattern: string): Promise<string[]> => {
  const segments = normalize(pattern.replace(/^\.\//, "")).split(sep).filter((s) => s !== "" && s !== ".");
  if (segments.some((s) => s === "..")) return [];
  const walk = async (rel: string, rest: readonly string[], depth: number): Promise<string[]> => {
    if (rest.length === 0) return [rel];
    const [head, ...tail] = rest as [string, ...string[]];
    if (!/[*?]/.test(head)) return walk(rel === "" ? head : join(rel, head), tail, depth);
    const dirs = (await files.dirs(rel)).filter((d) => !SKIPPED_DIRS.has(d));
    const found: string[] = [];
    if (head === "**") {
      found.push(...(await walk(rel, tail, depth)));
      if (depth < 4) for (const d of dirs) found.push(...(await walk(rel === "" ? d : join(rel, d), rest, depth + 1)));
      return found;
    }
    const re = segmentRegex(head);
    for (const d of dirs) if (re.test(d)) found.push(...(await walk(rel === "" ? d : join(rel, d), tail, depth)));
    return found;
  };
  return walk("", segments, 0);
};

const scriptsIn = async (files: ProjectFiles): Promise<E2eScript[]> => {
  const rootPkg = await readJson(files, "package.json");
  const has = async (rel: string) => (await files.text(rel)) !== null;
  const pm = (await has("pnpm-lock.yaml"))
    ? "pnpm"
    : (await has("yarn.lock"))
      ? "yarn"
      : (await has("bun.lock")) || (await has("bun.lockb"))
        ? "bun"
        : "npm";
  const negated = new Set<string>();
  const folders = new Set<string>();
  for (const pattern of await workspacePatterns(files, rootPkg)) {
    if (pattern.startsWith("!")) {
      for (const f of await expandPattern(files, pattern.slice(1))) negated.add(f);
      continue;
    }
    for (const f of await expandPattern(files, pattern)) folders.add(f);
  }
  const scriptsOf = (pkg: Record<string, unknown> | null): string[] => {
    const scripts = pkg?.["scripts"];
    if (typeof scripts !== "object" || scripts === null) return [];
    return Object.entries(scripts as Record<string, unknown>)
      .filter(([name, body]) => isE2eScriptName(name) && typeof body === "string" && body.trim() !== "")
      .map(([name]) => name);
  };
  const out: E2eScript[] = [];
  const add = (folder: string, pkg: Record<string, unknown> | null) => {
    for (const script of scriptsOf(pkg)) out.push({ folder, script, command: runScript(pm, script) });
  };
  add("", rootPkg);
  for (const folder of [...folders].filter((f) => f !== "" && !negated.has(f)).sort()) {
    add(folder, await readJson(files, join(folder, "package.json")));
  }
  return out;
};

/**
 * AFT-563: the e2e scripts of the project at `root`: its package.json and every workspace
 * package's (package.json `workspaces`, pnpm-workspace.yaml), root first, then by folder. Each
 * comes with how the root's package manager (by lockfile; npm when none) runs it in its folder.
 */
export const discoverE2eScripts = (root: string): Promise<E2eScript[]> => scriptsIn(diskFiles(root));

/** AFT-599: `discoverE2eScripts` as of commit `sha` of the repository at `repo` (none when git cannot read it). */
export const e2eScriptsAtCommit = (repo: string, sha: string): Promise<E2eScript[]> => scriptsIn(commitFiles(repo, sha));

/**
 * AFT-599 (review): the script names Test runs on its own, in order: the suite itself. The other
 * e2e scripts (`e2e:install`, `e2e:ui`, `test:e2e:watch`…) may set up, open a UI or never end:
 * they are only offered (the banner, the Tests settings), never run unasked.
 */
export const SUITE_SCRIPT_NAMES = ["e2e", "test:e2e"] as const;

/**
 * AFT-599: the package.json e2e script a project without an E2E command or config file runs as
 * its suite: an `e2e` (else `test:e2e`) script of the e2e project folder setting's package when it
 * is set, else of the first package that has one (root first, as `discoverE2eScripts` lists them).
 * With the folder set, only packages inside it count: none there is null, not another package's.
 * None when the owner answered the banner's "Use `…` as this project's e2e?" with "Not now"
 * (`scriptAsked` with no command): that answer is the owner's, and the script is then only offered
 * again in the Tests settings.
 */
export const suiteScriptOf = (
  settings: Pick<TestSettingValues, "e2eCommand" | "projectFolder" | "scriptAsked">,
  scripts: ReadonlyArray<E2eScript>,
): E2eScript | null => {
  if (settings.e2eCommand !== "" || settings.scriptAsked) return null;
  const suiteIn = (folder: string): E2eScript | null => {
    for (const name of SUITE_SCRIPT_NAMES) {
      const found = scripts.find((s) => normalize(s.folder) === normalize(folder) && s.script === name);
      if (found !== undefined) return found;
    }
    return null;
  };
  const folder = safeProjectFolder(settings.projectFolder);
  let candidates = scripts;
  if (folder !== null && folder !== "") {
    const inFolder = suiteIn(folder);
    if (inFolder !== null) return inFolder;
    // AFT-615: with a folder set, never another package's suite outside it (null: set up e2e).
    const root = normalize(folder).replace(/\/+$/, "");
    candidates = scripts.filter((s) => normalize(s.folder).startsWith(`${root}/`));
  }
  for (const f of new Set(candidates.map((s) => s.folder))) {
    const found = suiteIn(f);
    if (found !== null) return found;
  }
  return null;
};

/** What a suite in a worktree runs: its folder, the e2e config there (or null) and the command line. */
export interface SuiteResolution {
  readonly dir: string;
  readonly configFile: string | null;
  readonly command: string;
  /** AFT-599: the package.json script the command came from (no E2E command, no config file). */
  readonly script: E2eScript | null;
}

/**
 * AFT-599: the suite of the project checked out at `worktree`: the owner's E2E command in the e2e
 * project folder, else the folder's e2e config with `e2e run`, else the project's package.json e2e
 * script (`suiteScriptOf`) in that script's own folder. Null: no e2e at all (`SET_UP_E2E_COPY`).
 * The caller has checked the folder setting (`safeProjectFolder`) and checks that the returned
 * `dir` stays inside the worktree.
 */
export const resolveSuite = (settings: TestSettingValues, worktree: string, folder: string) =>
  Effect.gen(function* () {
    const dir = folder === "" ? worktree : join(worktree, folder);
    const configFile = yield* detectConfig(dir);
    if (settings.e2eCommand !== "") return { dir, configFile, command: settings.e2eCommand, script: null } satisfies SuiteResolution;
    if (configFile !== null) return { dir, configFile, command: yield* defaultSuiteCommand(dir), script: null } satisfies SuiteResolution;
    const script = suiteScriptOf(settings, yield* Effect.promise(() => discoverE2eScripts(worktree).catch(() => [])));
    if (script === null) return null;
    const scriptDir = script.folder === "" ? worktree : join(worktree, script.folder);
    return { dir: scriptDir, configFile: yield* detectConfig(scriptDir), command: script.command, script } satisfies SuiteResolution;
  });

/**
 * AFT-563: whether a card's approve skips Test (e2e), and why. A light card always does (risk
 * policy). A normal card does when its project has no e2e at all (`hasE2e`: a config file, an
 * E2E command or a package.json e2e script) and the owner did not require e2e. A strict card
 * does only when the owner let unit tests stand in for e2e in this project (AFT-599, an API-only
 * project: its merge checks still run); otherwise its Test asks for the set-up (`SET_UP_E2E_COPY`).
 */
export type TestSkip = "light" | "no-e2e" | "unit-tests" | null;
export const testSkipOf = (p: {
  readonly level: "light" | "normal" | "strict";
  readonly hasE2e: boolean;
  readonly requireE2e: boolean;
  readonly unitTestsStandIn?: boolean;
}): TestSkip => {
  if (p.level === "light") return "light";
  if (p.hasE2e) return null;
  if (p.unitTestsStandIn === true) return "unit-tests";
  if (p.level === "normal" && !p.requireE2e) return "no-e2e";
  return null;
};

/** The argv (no subcommand) that runs the project's `e2e` in `dir`. */
export const e2eArgv = (dir: string) =>
  Effect.gen(function* () {
    if (yield* isFile(join(dir, LOCAL_E2E_BIN))) return [join(dir, LOCAL_E2E_BIN)];
    const found = yield* detectPackageManager(dir);
    return [...(PACKAGE_MANAGERS.find((pm) => pm.name === found.name)?.exec ?? NPM_EXEC)];
  });

/** POSIX single-quoting for one shell word. */
export const shellQuote = (word: string): string =>
  /^[A-Za-z0-9_./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

/** The default suite command in `dir` (a shell command line; Aftermath appends `--output`). */
export const defaultSuiteCommand = (dir: string) =>
  Effect.map(e2eArgv(dir), (argv) => [...argv, E2E_RUN_SUBCOMMAND].map(shellQuote).join(" "));

/** Ruling K-R13: the browser check before a sandboxed suite, as a shell command line in `dir`. */
export const doctorCommand = (dir: string) =>
  Effect.map(e2eArgv(dir), (argv) => [...argv, ...E2E_DOCTOR_ARGS].map(shellQuote).join(" "));

/**
 * The turn MCP server of a test-writing turn: `e2e mcp` in the worktree, with telemetry off. The
 * agent CLI starts it in its own cwd (the worktree) with its env plus this `env`; `--config`
 * pins the worktree's config whatever that cwd is.
 *
 * None (null) when the project has no e2e config, i.e. it runs its tests with the owner's own E2E
 * command only (Aftermath's own project: `node scripts/board-e2e.mjs`): `e2e mcp` has no config
 * to drive there and is usually not even installed, so the agent CLI saw it exit at start
 * ("Connection closed") on every test-writing turn (harness card, 2026-12-12).
 *
 * Also none when no `e2e` CLI is installed in `dir` or a folder above it up to `root` (the
 * worktree): card worktrees get no install, and a package manager's exec of a missing bin exits at
 * start just the same. The server runs the installed bin itself, so it never depends on which
 * package manager's exec would have found it. A Yarn Plug'n'Play install has no `node_modules`: its
 * `.pnp.cjs` (written by the install, so present only once installed) makes it `yarn e2e mcp`. An
 * `e2e` installed only globally (on PATH) is not used: its version need not match the project's.
 */
export const e2eMcpServer = (dir: string, configFile: string | null, root: string = dir) =>
  Effect.gen(function* () {
    if (configFile === null) return null;
    const bin = yield* installedE2e(dir, root);
    const pnp = bin === null ? yield* yarnPnpRoot(dir, root) : null;
    if (bin === null && pnp === null) return null;
    return {
      type: "stdio",
      command: bin ?? "yarn",
      args: [...(bin === null ? ["e2e"] : []), E2E_MCP_SUBCOMMAND, "--config", join(dir, configFile)],
      env: { ...E2E_TELEMETRY_ENV },
    } satisfies TurnMcpServer as TurnMcpServer;
  });

/** The installed `e2e` CLI in `dir` or the nearest folder above it, up to `root`; null when none. */
export const installedE2e = (dir: string, root: string) =>
  Effect.gen(function* () {
    const top = resolve(root);
    for (let at = resolve(dir); ; at = dirname(at)) {
      if (yield* isFile(join(at, LOCAL_E2E_BIN))) return join(at, LOCAL_E2E_BIN);
      if (at === top || !at.startsWith(top + sep) || dirname(at) === at) return null;
    }
  });

/** The folder of a Yarn Plug'n'Play install (`.pnp.cjs`) at `dir` or above it, up to `root`; null when none. */
export const yarnPnpRoot = (dir: string, root: string) =>
  Effect.gen(function* () {
    const top = resolve(root);
    for (let at = resolve(dir); ; at = dirname(at)) {
      if (yield* isFile(join(at, ".pnp.cjs"))) return at;
      if (at === top || !at.startsWith(top + sep) || dirname(at) === at) return null;
    }
  });

// ---------------------------------------------------------------- settings

export interface TestSettingValues {
  readonly e2eCommand: string;
  readonly projectFolder: string;
  readonly appStartCommand: string;
  readonly appUrl: string;
  readonly timeoutMin: number;
  /** Passes on main in a row that release a quarantined test (automatic quarantine, 2026-12-13). */
  readonly quarantineReleaseAfter: number;
  /** How many times a "Flaky: <spec › test>" card's Test stage runs that test alone (harness 2026-12-15). */
  readonly flakyRepeat: number;
  /** The whole suite on main at least this often (hours) while the queue is busy (harness 2026-12-14). */
  readonly mainBatchHours: number;
  /** The owner let this project's suite run outside the card's sandbox. */
  readonly suiteUnsandboxed: boolean;
  /** Whether a test run first writes tests (`BOARD_TEST_TURN_KEY_PREFIX`). */
  readonly testTurn: TestTurnMode;
  /** AFT-563 `BOARD_REQUIRE_E2E_KEY_PREFIX`: a project with no e2e still sends normal cards to Test. */
  readonly requireE2e: boolean;
  /** AFT-563 `BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX`: the discovered-script question was answered. */
  readonly scriptAsked: boolean;
  /** AFT-599 `BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX`: with no e2e, unit tests (merge checks) stand in, strict cards included. */
  readonly unitTestsStandIn: boolean;
  /** AFT-564: the command run in a card's new worktree before its agent starts (empty: none). */
  readonly worktreeSetup: string;
  /** AFT-596: the gitignored paths copied into each card worktree, one per line (empty: none). */
  readonly worktreeFiles: string;
  /** AFT-596: the services checked before tests, one per line (empty: none). */
  readonly services: string;
}

/** A stored test-turn mode; the default when unset or unknown. */
export const parseTestTurn = (stored: string): TestTurnMode => {
  const v = stored.trim();
  return (TEST_TURN_MODES as readonly string[]).includes(v) ? (v as TestTurnMode) : TEST_TURN_DEFAULT;
};

export type TestTurnReason = "always" | "sandboxed" | "suite-only" | "has-specs" | "no-specs";

/**
 * Whether a test run goes straight to the suite (no test-writing turn), and why. `touchesSpecs`:
 * whether the card's change touches an e2e spec, read (by the engine) only when it matters, i.e.
 * `auto` with an unsandboxed suite; null when unknown (git failed): the turn runs. The turn
 * always runs when the suite is sandboxed: the suite's policy is the turn's own (ruling K-R13),
 * and with no turn there is none.
 */
export const testTurnDecision = (
  mode: TestTurnMode,
  suiteUnsandboxed: boolean,
  touchesSpecs: boolean | null,
): { readonly skip: boolean; readonly reason: TestTurnReason } => {
  if (mode === "always") return { skip: false, reason: "always" };
  if (!suiteUnsandboxed) return { skip: false, reason: "sandboxed" };
  if (mode === "never") return { skip: true, reason: "suite-only" };
  return touchesSpecs === true ? { skip: true, reason: "has-specs" } : { skip: false, reason: "no-specs" };
};

/** The card's activity line for the path a test run took (the drawer shows it). */
export const TEST_TURN_LINES: Record<TestTurnReason, string> = {
  always: "Tests: writing e2e tests first, then the suite",
  sandboxed: "Tests: writing e2e tests first (a sandboxed suite needs the turn), then the suite",
  "no-specs": "Tests: writing e2e tests first (the change has none), then the suite",
  "suite-only": "Tests: the suite only (no test-writing turn)",
  "has-specs": "Tests: the suite only (the change already has e2e tests)",
};

/** The stored value of an on `BOARD_SUITE_UNSANDBOXED_KEY_PREFIX` (anything else is off). */
export const SUITE_UNSANDBOXED_ON = "1";
/** What `setTestSettings` stores for the toggle. */
export const suiteUnsandboxedValue = (on: boolean): string => (on ? SUITE_UNSANDBOXED_ON : "");
/** Whether a stored value turns the toggle on: exactly `SUITE_UNSANDBOXED_ON`, nothing else. */
export const parseSuiteUnsandboxed = (stored: string): boolean => stored.trim() === SUITE_UNSANDBOXED_ON;

/**
 * Ruling K-R13, and the owner's "Run the test suite outside the sandbox": the suite's sandbox
 * policy. Off (the default): the test-writing turn's own policy (`turnPolicy`; null = that turn
 * ran unsandboxed, undefined = unknown, and an unknown policy runs nothing). On: no policy (null)
 * for the suite only; the turn itself was never affected.
 */
export const suiteSandboxPolicy = <P>(unsandboxed: boolean, turnPolicy: () => P | null | undefined): P | null | undefined =>
  unsandboxed ? null : turnPolicy();

export const projectKey = (prefix: string, projectId: string) => `${prefix}.${projectId}`;

/** A stored timeout, clamped; the default when unset or unreadable. */
export const parseTimeoutMin = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return TEST_TIMEOUT_MIN_DEFAULT;
  const n = Number.parseInt(raw.value, 10);
  if (!Number.isInteger(n)) return TEST_TIMEOUT_MIN_DEFAULT;
  return Math.min(TEST_TIMEOUT_MIN_MAX, Math.max(TEST_TIMEOUT_MIN_MIN, n));
};

/** A stored release count, clamped; the default (5) when unset or unreadable. */
export const parseQuarantineReleaseAfter = (raw: string): number => {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n)) return QUARANTINE_RELEASE_AFTER_DEFAULT;
  return Math.min(QUARANTINE_RELEASE_AFTER_MAX, Math.max(QUARANTINE_RELEASE_AFTER_MIN, n));
};

/** A stored flaky-test repeat count, clamped; the default (20) when unset or unreadable. */
export const parseFlakyRepeat = (raw: string): number => {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n)) return FLAKY_REPEAT_DEFAULT;
  return Math.min(FLAKY_REPEAT_MAX, Math.max(FLAKY_REPEAT_MIN, n));
};

/** A stored "whole suite on main every N hours", clamped; the default (3) when unset or unreadable. */
export const parseMainBatchHours = (raw: string): number => {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n)) return MAIN_BATCH_HOURS_DEFAULT;
  return Math.min(MAIN_BATCH_HOURS_MAX, Math.max(MAIN_BATCH_HOURS_MIN, n));
};

/** The project's test settings (empty strings when unset). Needs the SQL client. */
export const readTestSettings = (projectId: string) =>
  Effect.gen(function* () {
    const text = (prefix: string) =>
      Effect.map(Settings.get(projectKey(prefix, projectId)), (o) => Option.getOrElse(o, () => "").trim());
    return {
      e2eCommand: yield* text(BOARD_E2E_COMMAND_KEY_PREFIX),
      projectFolder: yield* text(BOARD_E2E_FOLDER_KEY_PREFIX),
      appStartCommand: yield* text(BOARD_APP_START_COMMAND_KEY_PREFIX),
      appUrl: yield* text(BOARD_APP_URL_KEY_PREFIX),
      timeoutMin: parseTimeoutMin(yield* Settings.get(BOARD_TEST_TIMEOUT_KEY)),
      quarantineReleaseAfter: parseQuarantineReleaseAfter(yield* text(BOARD_QUARANTINE_RELEASE_KEY_PREFIX)),
      flakyRepeat: parseFlakyRepeat(yield* text(BOARD_FLAKY_REPEAT_KEY_PREFIX)),
      mainBatchHours: parseMainBatchHours(yield* text(BOARD_MAIN_BATCH_HOURS_KEY_PREFIX)),
      suiteUnsandboxed: parseSuiteUnsandboxed(yield* text(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX)),
      testTurn: parseTestTurn(yield* text(BOARD_TEST_TURN_KEY_PREFIX)),
      requireE2e: parseSuiteUnsandboxed(yield* text(BOARD_REQUIRE_E2E_KEY_PREFIX)),
      scriptAsked: parseSuiteUnsandboxed(yield* text(BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX)),
      unitTestsStandIn: parseSuiteUnsandboxed(yield* text(BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX)),
      worktreeSetup: yield* text(BOARD_WORKTREE_SETUP_KEY_PREFIX),
      worktreeFiles: yield* text(BOARD_WORKTREE_FILES_KEY_PREFIX),
      services: yield* text(BOARD_SERVICES_KEY_PREFIX),
    } satisfies TestSettingValues;
  });

/**
 * AFT-563: whether a config file of `E2E_CONFIG_FILES` is at `folder` in the commit `sha` of the
 * repository at `repo` (`git cat-file -e`, read-only). Null when git cannot tell (no such commit,
 * no git): the caller fails closed.
 */
export const configAtCommit = async (repo: string, sha: string, folder: string): Promise<boolean | null> => {
  const run = (spec: string) =>
    new Promise<number | null>((done) => {
      execFile("git", ["cat-file", "-e", spec], { cwd: repo, timeout: 10_000 }, (error) =>
        done(error === null ? 0 : typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null),
      );
    });
  // The commit itself must be readable, else nothing below says "absent".
  if ((await run(`${sha}^{commit}`)) !== 0) return null;
  for (const name of E2E_CONFIG_FILES) {
    const path = folder === "" ? name : `${folder.split(sep).join("/")}/${name}`;
    if ((await run(`${sha}:${path}`)) === 0) return true;
  }
  return false;
};

/**
 * AFT-563: whether the project has any e2e for a card (an E2E command, or a config file in its e2e
 * folder in the card's worktree OR at the card's base `baseSha`) and whether the owner requires it.
 * The base is read so a card cannot switch its own Test off by deleting or renaming the config (as
 * the risk policy is read at the base); a config the card adds counts too. A base git cannot read,
 * or a folder setting that leaves the worktree, counts as set up: Test then runs or says what is
 * wrong. Needs the SQL client.
 */
export const e2ePresence = (projectId: string, worktree: string, baseSha?: string) =>
  Effect.gen(function* () {
    const settings = yield* readTestSettings(projectId);
    const folder = safeProjectFolder(settings.projectFolder);
    const inWorktree = () => detectConfig(folder === "" || folder === null ? worktree : join(worktree, folder));
    const atBase = () =>
      baseSha === undefined || folder === null ? Effect.succeed(false) : Effect.promise(() => configAtCommit(worktree, baseSha, folder));
    // AFT-599: a package.json e2e script counts too (Test runs it: `resolveSuite`), in the
    // worktree or at the base, as a config does: a card that removes the script still goes to Test.
    const hasScript = () =>
      Effect.promise(async () => {
        const now = await discoverE2eScripts(worktree).catch(() => []);
        if (suiteScriptOf(settings, now) !== null) return true;
        if (baseSha === undefined) return false;
        const before = await e2eScriptsAtCommit(worktree, baseSha).catch(() => []);
        return suiteScriptOf(settings, before) !== null;
      });
    const hasE2e =
      settings.e2eCommand !== "" ||
      folder === null ||
      (yield* inWorktree()) !== null ||
      (yield* atBase()) !== false ||
      (yield* hasScript());
    return { hasE2e, requireE2e: settings.requireE2e, unitTestsStandIn: settings.unitTestsStandIn };
  });

/**
 * A project folder setting as a safe relative path (`""` for the root), or null when it is
 * absolute or leaves the worktree (review M5).
 */
export const safeProjectFolder = (raw: string): string | null => {
  const folder = raw.trim();
  if (folder === "" || folder === ".") return "";
  if (isAbsolute(folder) || folder.includes("\0")) return null;
  const normal = normalize(folder).replace(/\/+$/, "");
  if (normal === ".." || normal.startsWith(`..${sep}`) || normal === ".") return normal === "." ? "" : null;
  return normal;
};
