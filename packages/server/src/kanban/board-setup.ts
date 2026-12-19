import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  type BoardSetup,
  type BoardSetupCheck,
  type BoardSetupPackage,
  type BoardSetupWarning,
  type E2eScript,
  MERGE_AUTO_KEY_PREFIX,
  MERGE_CHECKS_KEY_PREFIX,
  type ProjectProfile,
  TEST_SETTING_MAX,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import {
  defaultSuiteCommand,
  detectConfig,
  detectPackageManager,
  discoverE2eScripts,
  projectKey,
  readTestSettings,
  safeProjectFolder,
} from "./e2e-config.js";
import {
  AFFECTED_E2E_TESTS,
  AFFECTED_UNIT_TESTS,
  cleanMergeChecks,
  PACKAGING_EXTERNALS,
  parseMergeAuto,
  parseMergeChecks,
} from "./merge-queue.js";
import { detectProfile, EMPTY_PROFILE, VP_TYPECHECK, workspacePackages } from "./project-profile.js";
import { type PinnedManagerView, pinnedManagerView, profileStateFrom } from "./project-profile-store.js";
import { suggestedServices, suggestedWorktreeFiles, worktreeEnvInvalid } from "./worktree-env.js";
import { suggestedWorktreeSetup } from "./worktree-setup.js";

/*
 * UI v3 board setup (one screen, "set up an empty board"): what the board would run for a project,
 * detected from its checkout by the detection the Merge and Test settings already use (the
 * profile, the e2e config and scripts, the suggested worktree setup, the pinned package manager),
 * and the stored settings beside it. `ApplyBoardSetup` writes the owner's choices into those same
 * settings. The scan (file reads, plus a `corepack` / `<pm> --version` probe for a pin) is kept per
 * project until a rescan; the settings are read on every call.
 */

/** The CI files a project's own checks could be copied from (any one is enough). */
export const CI_FILES: ReadonlyArray<string> = [
  ".github/workflows",
  ".gitlab-ci.yml",
  ".circleci/config.yml",
  "azure-pipelines.yml",
  "bitbucket-pipelines.yml",
  ".buildkite",
  "Jenkinsfile",
];

/** What one scan of a checkout found (everything but the stored settings). */
export interface BoardSetupScan {
  readonly rootExists: boolean;
  readonly hasPackageJson: boolean;
  readonly lockfile: string | null;
  readonly detected: ProjectProfile;
  readonly packages: ReadonlyArray<BoardSetupPackage>;
  readonly pinned: PinnedManagerView | null;
  /** The folder the e2e part was read in (the stored project folder when the scan ran). */
  readonly e2eFolder: string;
  readonly configFile: string | null;
  readonly defaultCommand: string;
  readonly e2eScripts: ReadonlyArray<E2eScript>;
  readonly suggestedWorktreeSetup: string;
  /** AFT-596: the gitignored files main has that a worktree would lack ("" none). */
  readonly suggestedWorktreeFiles: string;
  /** AFT-596: the services docker-compose and .env files name ("" none). */
  readonly suggestedServices: string;
  readonly hasCi: boolean;
  readonly scannedAt: string;
}

const isDir = (path: string) =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );
const present = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/** Reads the checkout at `root` (`e2eFolder`: the stored e2e project folder, "" for the root). */
export const scanBoardSetup = (
  root: string,
  e2eFolder: string,
  opts: { readonly now?: () => Date; readonly pinned?: (root: string) => Promise<PinnedManagerView | null> } = {},
): Effect.Effect<BoardSetupScan> =>
  Effect.gen(function* () {
    const scannedAt = (opts.now ?? (() => new Date()))().toISOString();
    const rootExists = root !== "" && (yield* Effect.promise(() => isDir(root)));
    if (!rootExists) {
      return {
        rootExists: false,
        hasPackageJson: false,
        lockfile: null,
        detected: EMPTY_PROFILE,
        packages: [],
        pinned: null,
        e2eFolder,
        configFile: null,
        defaultCommand: "",
        e2eScripts: [],
        suggestedWorktreeSetup: "",
        suggestedWorktreeFiles: "",
        suggestedServices: "",
        hasCi: false,
        scannedAt,
      };
    }
    const dir = e2eFolder === "" ? root : join(root, e2eFolder);
    const pm = yield* detectPackageManager(root);
    const detected = yield* detectProfile(root);
    const packages = detected.workspaces ? yield* workspacePackages(root) : [];
    const readPin = opts.pinned ?? pinnedManagerView;
    const pinned = yield* Effect.promise(() => readPin(root).catch(() => null));
    const hasCi = yield* Effect.promise(async () => (await Promise.all(CI_FILES.map((f) => present(join(root, f))))).some(Boolean));
    return {
      rootExists: true,
      hasPackageJson: yield* Effect.promise(() => present(join(root, "package.json"))),
      lockfile: pm.lockfile,
      detected,
      packages,
      pinned,
      e2eFolder,
      configFile: yield* detectConfig(dir),
      defaultCommand: yield* defaultSuiteCommand(dir),
      e2eScripts: yield* Effect.promise(() => discoverE2eScripts(root).catch(() => [])),
      suggestedWorktreeSetup: yield* suggestedWorktreeSetup(root),
      suggestedWorktreeFiles: yield* suggestedWorktreeFiles(root),
      suggestedServices: yield* suggestedServices(root),
      hasCi,
      scannedAt,
    };
  });

/** A merge check's human label: the special tokens by name, a command by the task it runs. */
export const checkLabel = (command: string): string => {
  const c = command.trim();
  if (c === AFFECTED_UNIT_TESTS) return "Unit tests (affected packages)";
  if (c === AFFECTED_E2E_TESTS) return "E2E tests (affected)";
  if (c === PACKAGING_EXTERNALS) return "Packaging externals";
  if (c === VP_TYPECHECK) return "Typecheck";
  const words = c.split(/[\s:'"=]+/);
  const has = (w: string) => words.includes(w);
  if (has("typecheck") || has("tsc")) return "Typecheck";
  if (words.some((w) => /^(?:test:)?e2e(?::.*)?$/.test(w))) return "E2E tests";
  if (has("test") || has("vitest") || has("jest")) return "Unit tests";
  if (has("lint") || has("eslint") || has("oxlint")) return "Lint";
  if (has("build")) return "Build";
  return c;
};

export const labelled = (checks: ReadonlyArray<string>): BoardSetupCheck[] => checks.map((command) => ({ label: checkLabel(command), command }));

/** What the owner may want to fix before the board runs (pure). */
export const boardSetupWarnings = (
  scan: BoardSetupScan,
  p: { readonly defaultChecks: ReadonlyArray<string>; readonly e2eCommand: string },
): BoardSetupWarning[] => {
  if (!scan.rootExists) return [{ code: "project-missing", message: "The project folder is missing" }];
  const out: BoardSetupWarning[] = [];
  if (!scan.hasPackageJson) out.push({ code: "no-package-json", message: "No package.json at the project root" });
  else if (scan.lockfile === null) out.push({ code: "no-lockfile", message: "No lockfile: installs are not reproducible" });
  if (scan.pinned?.runner === "unavailable") {
    out.push({
      code: "pin-unavailable",
      message: `${scan.pinned.name}@${scan.pinned.version} is pinned, but neither corepack nor the PATH has it: installs fail`,
    });
  }
  if (p.defaultChecks.length === 0) {
    out.push({ code: "no-default-checks", message: "No typecheck or test script: there are no default merge checks" });
  }
  if (scan.configFile === null && scan.e2eScripts.length === 0 && p.e2eCommand === "") {
    out.push({ code: "no-e2e", message: "No e2e config or e2e script found" });
  }
  if (!scan.hasCi) out.push({ code: "no-ci", message: "No CI file to copy checks from" });
  return out;
};

/** The command to offer as the E2E command: the config's default, else the root's first e2e script. */
export const suggestedE2eCommand = (scan: BoardSetupScan): string | null => {
  if (scan.configFile !== null) return scan.defaultCommand;
  const rootScript = scan.e2eScripts.find((s) => s.folder === "");
  return rootScript === undefined ? null : rootScript.command;
};

/** The project's scans, kept per project until a rescan (or a change of its e2e folder). */
export interface BoardSetupScans {
  readonly get: (projectId: string, root: string, e2eFolder: string, rescan: boolean) => Effect.Effect<BoardSetupScan>;
}

export const makeBoardSetupScans = (scan: typeof scanBoardSetup = scanBoardSetup): BoardSetupScans => {
  const kept = new Map<string, { readonly root: string; readonly scan: BoardSetupScan }>();
  return {
    get: (projectId, root, e2eFolder, rescan) =>
      Effect.suspend(() => {
        const hit = kept.get(projectId);
        if (!rescan && hit !== undefined && hit.root === root && hit.scan.e2eFolder === e2eFolder) return Effect.succeed(hit.scan);
        return scan(root, e2eFolder).pipe(Effect.tap((s) => Effect.sync(() => kept.set(projectId, { root, scan: s }))));
      }),
  };
};

/** `DetectBoardSetup`: the scan (kept, or a new one) with the stored settings. Needs the SQL client. */
export const detectBoardSetup = (scans: BoardSetupScans, projectId: string, rescan: boolean) =>
  Effect.gen(function* () {
    const project = yield* Projects.get(projectId);
    const root = Option.isSome(project) ? project.value.path : "";
    const stored = yield* readTestSettings(projectId);
    const scan = yield* scans.get(projectId, root, safeProjectFolder(stored.projectFolder) ?? "", rescan);
    const profile = yield* profileStateFrom(projectId, root === "" ? null : root, scan.detected, scan.pinned);
    const read = (prefix: string) => Settings.get(projectKey(prefix, projectId));
    const current = parseMergeChecks(yield* read(MERGE_CHECKS_KEY_PREFIX), profile.defaultChecks);
    return {
      projectId,
      packageManager: {
        name: scan.detected.packageManager,
        lockfile: scan.lockfile,
        pinned: scan.pinned,
        corepack: scan.pinned?.runner === "corepack",
      },
      workspaces: { enabled: scan.detected.workspaces, packages: [...scan.packages], taskRunner: scan.detected.taskRunner },
      scripts: [...scan.detected.scripts],
      workspaceScripts: [...scan.detected.workspaceScripts],
      profileEdited: profile.edited,
      e2e: {
        configFile: scan.configFile,
        defaultCommand: scan.defaultCommand,
        suggestedCommand: suggestedE2eCommand(scan),
        command: stored.e2eCommand,
        scripts: [...scan.e2eScripts],
      },
      worktreeSetup: { suggested: scan.suggestedWorktreeSetup, current: stored.worktreeSetup },
      worktreeFiles: { suggested: scan.suggestedWorktreeFiles ?? "", current: stored.worktreeFiles },
      services: { suggested: scan.suggestedServices ?? "", current: stored.services },
      mergeChecks: {
        defaults: labelled(profile.defaultChecks),
        current: labelled(current),
        autoMerge: parseMergeAuto(yield* read(MERGE_AUTO_KEY_PREFIX)),
      },
      scannedAt: scan.scannedAt,
      warnings: boardSetupWarnings(scan, { defaultChecks: profile.defaultChecks, e2eCommand: stored.e2eCommand }),
    } satisfies BoardSetup;
  });

/**
 * `ApplyBoardSetup`'s fields checked together before anything is written: the `CardInvalid`
 * reason of the first bad one (as `SetMergeSettings` / `SetTestSettings` would fail), or null.
 */
export const applyBoardSetupInvalid = (p: {
  readonly mergeChecks?: ReadonlyArray<string> | undefined;
  readonly e2eCommand?: string | undefined;
  readonly worktreeSetup?: string | undefined;
  readonly worktreeFiles?: string | undefined;
  readonly services?: string | undefined;
}): "merge-checks" | "test-settings" | null => {
  if (p.mergeChecks !== undefined && cleanMergeChecks(p.mergeChecks) === null) return "merge-checks";
  for (const value of [p.e2eCommand, p.worktreeSetup, p.worktreeFiles, p.services]) {
    if (value !== undefined && value.trim().length > TEST_SETTING_MAX) return "test-settings";
  }
  if (worktreeEnvInvalid({ worktreeFiles: p.worktreeFiles, services: p.services }) !== null) return "test-settings";
  return null;
};
