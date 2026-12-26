import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import {
  CHECK_OSES,
  CHECK_RUN_ONS,
  CHECK_SCOPES,
  CHECK_TIERS,
  DEFAULT_PRESERVE_ON_RESET,
  DEFAULT_WORKFLOW_MERGE_CONFIG,
  DEFAULT_WORKFLOW_REVIEW_CONFIG,
  ECOSYSTEM_KINDS,
  MERGE_CHECK_KEY_MAX,
  WORKFLOW_CHECKS_MAX,
  WORKFLOW_CONFIG_FILE,
  WORKFLOW_CONFIG_MAX_BYTES,
  type CheckOs,
  type CheckRunOn,
  type CheckScope,
  type CheckTier,
  type EcosystemKind,
  type RiskLevel,
  type WorkflowCheckDef,
  type WorkflowConfig,
  type WorkflowMergeConfig,
  type WorkflowReviewConfig,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { detectProfile, shWord } from "./project-profile.js";
import { probeService } from "./worktree-env.js";

/*
 * Board Workflow v2.1: platform-, language-, and environment-independent toolchain discovery and
 * declarative `aftermath.workflow.json` configuration.
 *
 * Security & correctness invariants (B1, M3, M4, m1, m3):
 *   - `aftermath.workflow.json` is a C0 rule file (`isRuleFile`); read from trusted base only.
 *   - Fail-closed validation: mistyped `merge.*` / `review.*` fields return `WorkflowConfigError`.
 *   - Single-pass placeholder substitution prevents chained shell-injection re-expansion (B1).
 *   - Recursive brace-glob compilation handles wildcards inside `{*.ts,*.tsx}` without throwing (M3).
 *   - Platform-aware quoting & wrapper selection (`win32` vs POSIX, M4).
 */

export interface WorkflowConfigError {
  readonly file: string;
  readonly error: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const insideRoot = (raw: string): string | null => {
  const p = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (p === "" || isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p)) return null;
  const n = normalize(p).replace(/\\/g, "/");
  return n === "." || n === ".." || n.startsWith("../") ? null : n;
};

const REQUIREMENT_PATTERN = /^(?:env:.+|tcp:(?:[\w.-]+:)?\d{1,5}|cmd:[\w.-]+)$/;

const parseStringArray = (raw: unknown): ReadonlyArray<string> | null =>
  Array.isArray(raw) && raw.every((x) => typeof x === "string" && x.trim() !== "")
    ? [...new Set((raw as string[]).map((x) => x.trim()))]
    : null;

const SAFE_UNIT_NAME = /^[@A-Za-z0-9._/-]+$/;
const UNSAFE_WIN32_SHELL_CHARS = /[\r\n\0"%!&|<>^]/;

/** Platform-aware shell argument quoting (POSIX single quotes on macOS/Linux; safe double quotes on Windows). */
export const shellQuote = (arg: string, platform: NodeJS.Platform = process.platform): string => {
  if (platform === "win32") {
    if (UNSAFE_WIN32_SHELL_CHARS.test(arg)) {
      throw new Error(`unsafe Windows shell argument: ${arg}`);
    }
    if (/^[A-Za-z0-9_./\\:-]+$/.test(arg)) return arg;
    return `"${arg}"`;
  }
  return shWord(arg);
};

const parseOneCheck = (raw: unknown, idx: number): WorkflowCheckDef | string => {
  if (!isRecord(raw)) return `checks[${idx}] must be an object`;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (id === "" || !/^[\w.:-]+$/.test(id)) return `checks[${idx}].id must be a non-empty identifier`;
  const tier = raw.tier;
  if (typeof tier !== "string" || !(CHECK_TIERS as readonly string[]).includes(tier)) {
    return `checks[${idx}].tier must be one of ${CHECK_TIERS.join(", ")}`;
  }
  const scope = raw.scope ?? "repo";
  if (typeof scope !== "string" || !(CHECK_SCOPES as readonly string[]).includes(scope)) {
    return `checks[${idx}].scope must be one of ${CHECK_SCOPES.join(", ")}`;
  }
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (command === "") return `checks[${idx}].command must be non-empty`;

  const label = typeof raw.label === "string" && raw.label.trim() !== "" ? raw.label.trim() : undefined;
  const affectedCommand =
    typeof raw.affectedCommand === "string" && raw.affectedCommand.trim() !== "" ? raw.affectedCommand.trim() : undefined;

  let inputs: ReadonlyArray<string> | undefined;
  if (raw.inputs !== undefined) {
    const parsed = parseStringArray(raw.inputs);
    if (parsed === null) return `checks[${idx}].inputs must be an array of non-empty strings`;
    inputs = parsed;
  }

  let requires: ReadonlyArray<string> | undefined;
  if (raw.requires !== undefined) {
    const parsed = parseStringArray(raw.requires);
    if (parsed === null) return `checks[${idx}].requires must be an array of non-empty strings`;
    const validReqs: string[] = [];
    for (const r of parsed) {
      if (!REQUIREMENT_PATTERN.test(r)) return `checks[${idx}].requires has invalid entry "${r}"`;
      if (r.startsWith("env:")) {
        const rel = insideRoot(r.slice(4));
        if (rel === null) return `checks[${idx}].requires env path escapes root: "${r}"`;
        validReqs.push(`env:${rel}`);
      } else {
        validReqs.push(r);
      }
    }
    requires = validReqs;
  }

  let os: ReadonlyArray<CheckOs> | undefined;
  if (raw.os !== undefined) {
    const parsed = parseStringArray(raw.os);
    if (parsed === null || !parsed.every((x) => (CHECK_OSES as readonly string[]).includes(x))) {
      return `checks[${idx}].os must contain only ${CHECK_OSES.join(", ")}`;
    }
    os = parsed as ReadonlyArray<CheckOs>;
  }

  let runOn: ReadonlyArray<CheckRunOn> | undefined;
  if (raw.runOn !== undefined) {
    const parsed = parseStringArray(raw.runOn);
    if (parsed === null || !parsed.every((x) => (CHECK_RUN_ONS as readonly string[]).includes(x))) {
      return `checks[${idx}].runOn must contain only ${CHECK_RUN_ONS.join(", ")}`;
    }
    runOn = parsed as ReadonlyArray<CheckRunOn>;
  }

  let dir: string | undefined;
  if (raw.dir !== undefined) {
    if (typeof raw.dir !== "string") return `checks[${idx}].dir must be a string`;
    const clean = insideRoot(raw.dir);
    if (clean === null) return `checks[${idx}].dir must stay inside the repository`;
    dir = clean;
  }

  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs < 1_000) {
      return `checks[${idx}].timeoutMs must be an integer >= 1000`;
    }
    timeoutMs = raw.timeoutMs;
  }

  let ecosystem: EcosystemKind | undefined;
  if (raw.ecosystem !== undefined) {
    if (typeof raw.ecosystem !== "string" || !(ECOSYSTEM_KINDS as readonly string[]).includes(raw.ecosystem)) {
      return `checks[${idx}].ecosystem is invalid`;
    }
    ecosystem = raw.ecosystem as EcosystemKind;
  }

  return {
    id,
    ...(label !== undefined ? { label } : {}),
    tier: tier as CheckTier,
    scope: scope as CheckScope,
    command,
    ...(affectedCommand !== undefined ? { affectedCommand } : {}),
    ...(inputs !== undefined ? { inputs } : {}),
    ...(requires !== undefined ? { requires } : {}),
    ...(os !== undefined ? { os } : {}),
    ...(runOn !== undefined ? { runOn } : {}),
    ...(dir !== undefined ? { dir } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(ecosystem !== undefined ? { ecosystem } : {}),
  };
};

const parseBoolField = (obj: Record<string, unknown>, key: string, fallback: boolean): boolean | string => {
  const v = obj[key];
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") return `${key} must be a boolean`;
  return v;
};

const parseIntField = (obj: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number | string => {
  const v = obj[key];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    return `${key} must be an integer between ${min} and ${max}`;
  }
  return v;
};

/** Parses and validates `aftermath.workflow.json` text. Fail-closed on any invalid syntax or mistyped field (m1). */
export const parseWorkflowConfig = (text: string): WorkflowConfig | WorkflowConfigError => {
  const err = (error: string): WorkflowConfigError => ({ file: WORKFLOW_CONFIG_FILE, error });
  if (text.length > WORKFLOW_CONFIG_MAX_BYTES) return err("file exceeds 128 KB limit");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err("not valid JSON");
  }
  if (!isRecord(raw)) return err("root must be a JSON object");
  if (raw.version !== undefined && raw.version !== 1) return err("only version 1 is supported");

  let preserveOnReset: ReadonlyArray<string> = DEFAULT_PRESERVE_ON_RESET;
  if (raw.preserveOnReset !== undefined) {
    const parsed = parseStringArray(raw.preserveOnReset);
    if (parsed === null) return err("preserveOnReset must be an array of relative paths");
    const cleaned: string[] = [];
    for (const p of parsed) {
      const c = insideRoot(p);
      if (c === null) return err(`preserveOnReset path escapes root: "${p}"`);
      cleaned.push(c);
    }
    preserveOnReset = cleaned;
  }

  const rawChecks = raw.checks ?? [];
  if (!Array.isArray(rawChecks)) return err("checks must be an array");
  if (rawChecks.length > WORKFLOW_CHECKS_MAX) return err(`at most ${WORKFLOW_CHECKS_MAX} checks allowed`);
  const checks: WorkflowCheckDef[] = [];
  const seenIds = new Set<string>();
  for (const [i, item] of rawChecks.entries()) {
    const parsed = parseOneCheck(item, i);
    if (typeof parsed === "string") return err(parsed);
    if (seenIds.has(parsed.id)) return err(`duplicate check id "${parsed.id}"`);
    seenIds.add(parsed.id);
    checks.push(parsed);
  }

  if (raw.merge !== undefined && !isRecord(raw.merge)) return err("merge must be an object");
  const rawMerge = isRecord(raw.merge) ? raw.merge : {};
  const optimisticPostMerge = parseBoolField(rawMerge, "optimisticPostMerge", DEFAULT_WORKFLOW_MERGE_CONFIG.optimisticPostMerge);
  if (typeof optimisticPostMerge === "string") return err(`merge.${optimisticPostMerge}`);
  const autoRevertOnMainRed = parseBoolField(rawMerge, "autoRevertOnMainRed", DEFAULT_WORKFLOW_MERGE_CONFIG.autoRevertOnMainRed);
  if (typeof autoRevertOnMainRed === "string") return err(`merge.${autoRevertOnMainRed}`);
  const maxBatchSize = parseIntField(rawMerge, "maxBatchSize", DEFAULT_WORKFLOW_MERGE_CONFIG.maxBatchSize, 1, 16);
  if (typeof maxBatchSize === "string") return err(`merge.${maxBatchSize}`);
  const allowStackedDeps = parseBoolField(rawMerge, "allowStackedDeps", DEFAULT_WORKFLOW_MERGE_CONFIG.allowStackedDeps);
  if (typeof allowStackedDeps === "string") return err(`merge.${allowStackedDeps}`);
  const conflictFixerMaxLines = parseIntField(
    rawMerge,
    "conflictFixerMaxLines",
    DEFAULT_WORKFLOW_MERGE_CONFIG.conflictFixerMaxLines,
    0,
    500,
  );
  if (typeof conflictFixerMaxLines === "string") return err(`merge.${conflictFixerMaxLines}`);
  const merge: WorkflowMergeConfig = {
    optimisticPostMerge,
    autoRevertOnMainRed,
    maxBatchSize,
    allowStackedDeps,
    conflictFixerMaxLines,
  };

  if (raw.review !== undefined && !isRecord(raw.review)) return err("review must be an object");
  const rawReview = isRecord(raw.review) ? raw.review : {};
  const adaptiveDepth = parseBoolField(rawReview, "adaptiveDepth", DEFAULT_WORKFLOW_REVIEW_CONFIG.adaptiveDepth);
  if (typeof adaptiveDepth === "string") return err(`review.${adaptiveDepth}`);
  const stewardMaxLines = parseIntField(rawReview, "stewardMaxLines", DEFAULT_WORKFLOW_REVIEW_CONFIG.stewardMaxLines, 0, 200);
  if (typeof stewardMaxLines === "string") return err(`review.${stewardMaxLines}`);
  const microMutationAdvisory = parseBoolField(
    rawReview,
    "microMutationAdvisory",
    DEFAULT_WORKFLOW_REVIEW_CONFIG.microMutationAdvisory,
  );
  if (typeof microMutationAdvisory === "string") return err(`review.${microMutationAdvisory}`);
  const crossModel = parseBoolField(rawReview, "crossModel", DEFAULT_WORKFLOW_REVIEW_CONFIG.crossModel);
  if (typeof crossModel === "string") return err(`review.${crossModel}`);
  const review: WorkflowReviewConfig = { adaptiveDepth, stewardMaxLines, microMutationAdvisory, crossModel };

  let hiddenChecksDir: string | undefined;
  if (raw.hiddenChecksDir !== undefined) {
    if (typeof raw.hiddenChecksDir !== "string" || raw.hiddenChecksDir.trim() === "") {
      return err("hiddenChecksDir must be a non-empty path string");
    }
    hiddenChecksDir = raw.hiddenChecksDir.trim();
  }
  let maxWarmSlots: number | undefined;
  if (raw.maxWarmSlots !== undefined) {
    const parsedSlots = parseIntField(raw, "maxWarmSlots", 4, 0, 16);
    if (typeof parsedSlots === "string") return err(parsedSlots);
    maxWarmSlots = parsedSlots;
  }

  return {
    version: 1,
    preserveOnReset,
    checks,
    merge,
    review,
    ...(hiddenChecksDir !== undefined ? { hiddenChecksDir } : {}),
    ...(maxWarmSlots !== undefined ? { maxWarmSlots } : {}),
  };
};

export const isWorkflowConfigError = (v: WorkflowConfig | WorkflowConfigError): v is WorkflowConfigError =>
  "error" in v && "file" in v;

// ------------------------------------------------------------------------------------- Multi-language detectors

const fileExists = (p: string): Promise<boolean> =>
  stat(p).then(
    () => true,
    () => false,
  );

const readText = (p: string): Promise<string | null> => readFile(p, "utf8").catch(() => null);

export interface DetectedToolchain {
  readonly ecosystems: ReadonlyArray<EcosystemKind>;
  readonly checks: ReadonlyArray<WorkflowCheckDef>;
  readonly preserveOnReset: ReadonlyArray<string>;
}

const detectPython = async (root: string, platform: NodeJS.Platform): Promise<ReadonlyArray<WorkflowCheckDef>> => {
  const pyproject = await readText(join(root, "pyproject.toml"));
  const hasPytestIni = await fileExists(join(root, "pytest.ini"));
  const hasSetupPy = await fileExists(join(root, "setup.py"));
  if (pyproject === null && !hasPytestIni && !hasSetupPy) return [];

  const usesUv = (await fileExists(join(root, "uv.lock"))) || (pyproject !== null && /\[tool\.uv\]/.test(pyproject));
  const usesPoetry = !usesUv && ((await fileExists(join(root, "poetry.lock"))) || (pyproject !== null && /\[tool\.poetry\]/.test(pyproject)));
  const pyBin = platform === "win32" ? "python" : "python3";
  const runner = usesUv ? "uv run" : usesPoetry ? "poetry run" : `${pyBin} -m`;
  const reqBin = usesUv ? "cmd:uv" : usesPoetry ? "cmd:poetry" : `cmd:${pyBin}`;
  const checks: WorkflowCheckDef[] = [];

  if (pyproject !== null && /ruff/.test(pyproject)) {
    checks.push({
      id: "python:ruff",
      label: "ruff check",
      tier: "fast",
      scope: "files",
      command: `${runner} ruff check .`,
      affectedCommand: `${runner} ruff check {files}`,
      inputs: ["**/*.py", "pyproject.toml", "ruff.toml"],
      requires: [reqBin],
      ecosystem: "python",
    });
  }
  if (pyproject !== null && /\bmypy\b/.test(pyproject)) {
    checks.push({
      id: "python:mypy",
      label: "mypy",
      tier: "fast",
      scope: "repo",
      command: `${runner} mypy .`,
      inputs: ["**/*.py", "pyproject.toml", "mypy.ini"],
      requires: [reqBin],
      ecosystem: "python",
    });
  }
  const pytestCmd = usesUv ? "uv run pytest" : usesPoetry ? "poetry run pytest" : `${pyBin} -m pytest`;
  checks.push({
    id: "python:pytest",
    label: "pytest",
    tier: "fast",
    scope: "repo",
    command: pytestCmd,
    inputs: ["**/*.py", "pyproject.toml", "pytest.ini"],
    requires: [reqBin],
    ecosystem: "python",
  });
  return checks;
};

const detectGo = async (root: string): Promise<ReadonlyArray<WorkflowCheckDef>> => {
  if (!(await fileExists(join(root, "go.mod")))) return [];
  return [
    {
      id: "go:vet",
      label: "go vet",
      tier: "fast",
      scope: "repo",
      command: "go vet ./...",
      inputs: ["**/*.go", "go.mod", "go.sum"],
      requires: ["cmd:go"],
      ecosystem: "go",
    },
    {
      id: "go:test",
      label: "go test",
      tier: "fast",
      scope: "repo",
      command: "go test ./...",
      inputs: ["**/*.go", "go.mod", "go.sum"],
      requires: ["cmd:go"],
      ecosystem: "go",
    },
  ];
};

const detectRust = async (root: string): Promise<ReadonlyArray<WorkflowCheckDef>> => {
  const cargo = await readText(join(root, "Cargo.toml"));
  if (cargo === null) return [];
  const isWorkspace = /\[workspace\]/.test(cargo);
  return [
    {
      id: "rust:check",
      label: "cargo check",
      tier: "fast",
      scope: "repo",
      command: isWorkspace ? "cargo check --workspace --all-targets" : "cargo check --all-targets",
      inputs: ["**/*.rs", "**/Cargo.toml", "Cargo.lock"],
      requires: ["cmd:cargo"],
      ecosystem: "rust",
    },
    {
      id: "rust:test",
      label: "cargo test",
      tier: "fast",
      scope: isWorkspace ? "affected-unit" : "repo",
      command: isWorkspace ? "cargo test --workspace" : "cargo test",
      ...(isWorkspace ? { affectedCommand: "cargo test {cargoPackages}" } : {}),
      inputs: ["**/*.rs", "**/Cargo.toml", "Cargo.lock"],
      requires: ["cmd:cargo"],
      ecosystem: "rust",
    },
  ];
};

const detectSwift = async (root: string): Promise<ReadonlyArray<WorkflowCheckDef>> => {
  if (!(await fileExists(join(root, "Package.swift")))) return [];
  return [
    {
      id: "swift:test",
      label: "swift test",
      tier: "fast",
      scope: "repo",
      command: "swift test",
      inputs: ["**/*.swift", "Package.swift", "Package.resolved"],
      requires: ["cmd:swift"],
      ecosystem: "swift",
    },
  ];
};

const detectJvm = async (root: string, platform: NodeJS.Platform): Promise<ReadonlyArray<WorkflowCheckDef>> => {
  const hasGradle = (await fileExists(join(root, "build.gradle"))) || (await fileExists(join(root, "build.gradle.kts")));
  if (hasGradle) {
    const wrapperFile = platform === "win32" ? "gradlew.bat" : "gradlew";
    const wrapper = await fileExists(join(root, wrapperFile));
    const bin = wrapper ? (platform === "win32" ? "gradlew.bat" : "./gradlew") : "gradle";
    return [
      {
        id: "jvm:gradle-test",
        label: "gradle test",
        tier: "fast",
        scope: "repo",
        command: `${bin} test`,
        inputs: ["**/*.java", "**/*.kt", "**/build.gradle*", "settings.gradle*"],
        requires: wrapper ? [] : ["cmd:gradle"],
        ecosystem: "jvm",
      },
    ];
  }
  if (await fileExists(join(root, "pom.xml"))) {
    const wrapperFile = platform === "win32" ? "mvnw.cmd" : "mvnw";
    const wrapper = await fileExists(join(root, wrapperFile));
    const bin = wrapper ? (platform === "win32" ? "mvnw.cmd" : "./mvnw") : "mvn";
    return [
      {
        id: "jvm:maven-test",
        label: "maven test",
        tier: "fast",
        scope: "repo",
        command: `${bin} test`,
        inputs: ["**/*.java", "**/*.kt", "**/pom.xml"],
        requires: wrapper ? [] : ["cmd:mvn"],
        ecosystem: "jvm",
      },
    ];
  }
  return [];
};

const detectGeneric = async (root: string): Promise<ReadonlyArray<WorkflowCheckDef>> => {
  const makefile = await readText(join(root, "Makefile"));
  if (makefile !== null && /^test\s*:/m.test(makefile)) {
    return [
      {
        id: "generic:make-test",
        label: "make test",
        tier: "fast",
        scope: "repo",
        command: "make test",
        requires: ["cmd:make"],
        ecosystem: "generic",
      },
    ];
  }
  const justfile = await readText(join(root, "justfile"));
  if (justfile !== null && /^test\b.*:/m.test(justfile)) {
    return [
      {
        id: "generic:just-test",
        label: "just test",
        tier: "fast",
        scope: "repo",
        command: "just test",
        requires: ["cmd:just"],
        ecosystem: "generic",
      },
    ];
  }
  return [];
};

const detectJsChecks = (root: string): Effect.Effect<ReadonlyArray<WorkflowCheckDef>> =>
  Effect.gen(function* () {
    const hasPkg = yield* Effect.promise(() => fileExists(join(root, "package.json")));
    if (!hasPkg) return [];
    const profile = yield* detectProfile(root);
    const checks: WorkflowCheckDef[] = [];
    const runPrefix =
      profile.packageManager === "pnpm"
        ? "pnpm run"
        : profile.packageManager === "yarn"
          ? "yarn run"
          : profile.packageManager === "bun"
            ? "bun run"
            : "npm run";

    if (profile.taskRunner === "vp") {
      checks.push({
        id: "js:typecheck",
        label: "vp typecheck",
        tier: "fast",
        scope: "repo",
        command: "vp run -r typecheck",
        inputs: ["**/*.ts", "**/*.tsx", "**/tsconfig*.json", "**/package.json"],
        ecosystem: "js",
      });
      checks.push({
        id: "js:unit",
        label: "vp test",
        tier: "fast",
        scope: "affected-unit",
        command: "vp test run",
        affectedCommand: "vp test run {unitPaths}",
        inputs: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.mjs", "**/package.json"],
        ecosystem: "js",
      });
    } else {
      if (profile.scripts.includes("typecheck")) {
        checks.push({
          id: "js:typecheck",
          label: "typecheck",
          tier: "fast",
          scope: "repo",
          command: `${runPrefix} typecheck`,
          inputs: ["**/*.ts", "**/*.tsx", "**/tsconfig*.json", "**/package.json"],
          ecosystem: "js",
        });
      }
      if (profile.scripts.includes("lint")) {
        checks.push({
          id: "js:lint",
          label: "lint",
          tier: "fast",
          scope: "repo",
          command: `${runPrefix} lint`,
          inputs: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.mjs"],
          ecosystem: "js",
        });
      }
      if (profile.scripts.includes("test") || profile.workspaceScripts.includes("test")) {
        // Use `{pnpmFilters}` so 2+ affected units become `--filter ./packages/a --filter ./packages/b` (M4).
        const affectedCmd =
          profile.workspaces && profile.packageManager === "pnpm" ? "pnpm {pnpmFilters} test" : undefined;
        checks.push({
          id: "js:unit",
          label: "unit tests",
          tier: "fast",
          scope: profile.workspaces ? "affected-unit" : "repo",
          command: profile.scripts.includes("test") ? `${runPrefix} test` : `${profile.packageManager} test`,
          ...(affectedCmd !== undefined ? { affectedCommand: affectedCmd } : {}),
          inputs: ["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.mjs", "**/package.json"],
          ecosystem: "js",
        });
      }
    }
    return checks;
  });

/** Auto-detects all ecosystems present in `root` (supports polyglot repositories across OSes). */
export const detectToolchain = (root: string, platform: NodeJS.Platform = process.platform): Effect.Effect<DetectedToolchain> =>
  Effect.gen(function* () {
    const js = yield* detectJsChecks(root);
    const [py, go, rust, swift, jvm, generic] = yield* Effect.promise(() =>
      Promise.all([
        detectPython(root, platform),
        detectGo(root),
        detectRust(root),
        detectSwift(root),
        detectJvm(root, platform),
        detectGeneric(root),
      ]),
    );
    const checks = [...js, ...py, ...go, ...rust, ...swift, ...jvm];
    const finalChecks = checks.length > 0 ? checks : [...generic];
    const ecosystems = [...new Set(finalChecks.map((c) => c.ecosystem).filter((e): e is EcosystemKind => e !== undefined))];
    return { ecosystems, checks: finalChecks, preserveOnReset: DEFAULT_PRESERVE_ON_RESET };
  });

/**
 * Loads the project's effective `WorkflowConfig` from `trustedRoot` (`main` checkout, never the
 * unreviewed card branch). When `aftermath.workflow.json` exists and is valid, it is authoritative;
 * if unreadable/invalid, returns `WorkflowConfigError` (fail-closed); when absent, auto-detects.
 */
export const loadWorkflowConfig = (
  trustedRoot: string,
  platform: NodeJS.Platform = process.platform,
): Effect.Effect<WorkflowConfig | WorkflowConfigError> =>
  Effect.gen(function* () {
    const configPath = join(trustedRoot, WORKFLOW_CONFIG_FILE);
    const exists = yield* Effect.promise(() => fileExists(configPath));
    if (exists) {
      const text = yield* Effect.promise(() => readText(configPath));
      if (text === null) return { file: WORKFLOW_CONFIG_FILE, error: "could not read file" } satisfies WorkflowConfigError;
      return parseWorkflowConfig(text);
    }
    const detected = yield* detectToolchain(trustedRoot, platform);
    return {
      version: 1,
      preserveOnReset: detected.preserveOnReset,
      checks: detected.checks,
      merge: DEFAULT_WORKFLOW_MERGE_CONFIG,
      review: DEFAULT_WORKFLOW_REVIEW_CONFIG,
    } satisfies WorkflowConfig;
  });

// ------------------------------------------------------------------------------------- Glob matching & resolution

/** Compiles a POSIX glob segment recursively so wildcards inside `{*.ts,*.tsx}` work cleanly (M3). */
const compileGlobBody = (norm: string): string => {
  let re = "";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i]!;
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 3;
      } else {
        re += ".*";
        i += 2;
      }
    } else if (ch === "*") {
      re += "[^/]*";
      i += 1;
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (ch === "{") {
      const close = norm.indexOf("}", i);
      if (close > i) {
        const parts = norm
          .slice(i + 1, close)
          .split(",")
          .map((part) => compileGlobBody(part));
        re += `(?:${parts.join("|")})`;
        i = close + 1;
      } else {
        re += "\\{";
        i += 1;
      }
    } else {
      re += ch.replace(/[.+^$|()[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return re;
};

/** Minimal POSIX glob matcher (`*`, `?`, `**`, `{a,b}`, `{*.ts,*.tsx}`) without external dependencies. */
export const globToRegExp = (pattern: string): RegExp => {
  const norm = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  return new RegExp(`^${compileGlobBody(norm)}$`);
};

export const matchesAnyGlob = (filePath: string, patterns: ReadonlyArray<string> | undefined): boolean => {
  if (patterns === undefined || patterns.length === 0) return true;
  const clean = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((p) => globToRegExp(p).test(clean));
};

export interface CapabilityProbe {
  readonly platform: NodeJS.Platform;
  readonly fileExists: (rel: string) => Promise<boolean>;
  readonly tcpListening: (host: string, port: number) => Promise<boolean>;
  readonly hasCommand: (binary: string) => Promise<boolean>;
}

/** Maximum command length accepted by remote runners (`RunMergeCheck` schema: `MERGE_CHECK_KEY_MAX * 2` = 4000). */
export const WORKFLOW_COMMAND_MAX_LENGTH = MERGE_CHECK_KEY_MAX * 2;

const commandOnPath = (binary: string, extraPath?: string): Promise<boolean> =>
  new Promise((resolve) => {
    const cmd = process.platform === "win32" ? "where" : "which";
    const env =
      extraPath === undefined || extraPath === ""
        ? process.env
        : { ...process.env, PATH: extraPath };
    execFile(cmd, [binary], { timeout: 5_000, env }, (err) => resolve(err === null));
  });

export const commandAvailableInWorktree = async (
  worktree: string,
  binary: string,
  opts?: { readonly dir?: string; readonly extraPath?: string },
): Promise<boolean> => {
  if (await commandOnPath(binary, opts?.extraPath)) return true;
  if (!/^[\w.-]+$/.test(binary)) return false;
  const dirs = opts?.dir !== undefined && opts.dir !== "" ? [worktree, join(worktree, opts.dir)] : [worktree];
  for (const base of dirs) {
    const localCandidates =
      process.platform === "win32"
        ? [join(base, "node_modules", ".bin", `${binary}.cmd`), join(base, "node_modules", ".bin", binary)]
        : [join(base, "node_modules", ".bin", binary)];
    for (const candidate of localCandidates) {
      if (await fileExists(candidate)) return true;
    }
  }
  return false;
};

export const defaultCapabilityProbe = (
  worktree: string,
  opts?: { readonly dir?: string; readonly extraPath?: string },
): CapabilityProbe => ({
  platform: process.platform,
  fileExists: (rel) => fileExists(join(worktree, rel)),
  tcpListening: (host, port) => probeService({ kind: "tcp", host, port }),
  hasCommand: (bin) => commandAvailableInWorktree(worktree, bin, opts),
});

export interface ResolvedWorkflowCheck {
  readonly def: WorkflowCheckDef;
  readonly label: string;
  readonly command: string;
  readonly dir: string;
  /** Non-null when this check is cleanly skipped (OS mismatch, missing requirement, or no matching changed inputs). */
  readonly skipReason: string | null;
}

/** Whether a check runs for a given risk level & stage (`hand-in`, `verify`, `merge`, `post-merge`). */
export const checkAppliesToRisk = (
  def: WorkflowCheckDef,
  risk: RiskLevel,
  stage: "hand-in" | "verify" | "merge" | "post-merge",
): boolean => {
  // Hand-in is strictly a fast Tier 0 gate: never run heavy/slow checks at hand-in (m1).
  if (stage === "hand-in" && def.tier !== "fast") return false;

  if (def.runOn !== undefined && def.runOn.length > 0) {
    if (stage === "post-merge") return def.runOn.includes("post-merge") || def.runOn.includes("always");
    if (def.runOn.includes("always")) return true;
    if (risk === "strict") return def.runOn.includes("strict") || def.runOn.includes("normal");
    if (risk === "normal") return def.runOn.includes("normal");
    return false;
  }
  if (stage === "hand-in") return def.tier === "fast";
  if (stage === "post-merge") return def.tier === "heavy" || def.tier === "integration";
  if (risk === "light") return def.tier === "fast";
  return true;
};

/** Derives unique affected directories (for Go/Python) and unit roots (nearest package/crate dir). */
export const affectedTargetsForFiles = (
  changedFiles: ReadonlyArray<string>,
  knownUnitDirs: ReadonlyArray<string> = [],
): {
  readonly files: ReadonlyArray<string>;
  readonly dirs: ReadonlyArray<string>;
  readonly unitPaths: ReadonlyArray<string>;
} => {
  const clean = changedFiles.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")).filter((f) => f !== "");
  const dirSet = new Set<string>();
  const unitSet = new Set<string>();
  const sortedUnits = [...knownUnitDirs].sort((a, b) => b.length - a.length);
  for (const f of clean) {
    const d = dirname(f);
    dirSet.add(d === "." ? "." : `./${d}`);
    const unit = sortedUnits.find((u) => f === u || f.startsWith(`${u}/`));
    if (unit !== undefined) unitSet.add(unit);
  }
  return {
    files: [...new Set(clean)].sort(),
    dirs: [...dirSet].sort(),
    unitPaths: [...unitSet].sort(),
  };
};

const PLACEHOLDER_RE = /\{(unitPaths|unitNames|cargoPackages|pnpmFilters|dirs|files)\}/g;

/**
 * Resolves a project's checks against `changedFiles`, OS/capability probes, and risk/stage.
 * Uses single-pass placeholder expansion (B1) and platform-aware shell quoting (M4).
 */
export const resolveWorkflowChecks = async (p: {
  readonly config: WorkflowConfig;
  readonly changedFiles: ReadonlyArray<string>;
  readonly risk: RiskLevel;
  readonly stage: "hand-in" | "verify" | "merge" | "post-merge";
  readonly probe: CapabilityProbe;
  readonly knownUnitDirs?: ReadonlyArray<string>;
  readonly unitNameByPath?: ReadonlyMap<string, string>;
  /** When true, skip local OS and `requires` checks so callers can choose runner placement & install deps first. */
  readonly deferCapabilities?: boolean;
}): Promise<ReadonlyArray<ResolvedWorkflowCheck>> => {
  const out: ResolvedWorkflowCheck[] = [];

  for (const def of p.config.checks) {
    const label = def.label ?? def.id;
    const dir = def.dir ?? "";
    if (!checkAppliesToRisk(def, p.risk, p.stage)) continue;

    if (!p.deferCapabilities && def.os !== undefined && def.os.length > 0 && !def.os.includes(p.probe.platform as CheckOs)) {
      out.push({
        def,
        label,
        command: def.command,
        dir,
        skipReason: `requires OS ${def.os.join("/")}, current is ${p.probe.platform}`,
      });
      continue;
    }

    const matchingFiles =
      p.changedFiles.length === 0 ? [] : p.changedFiles.filter((f) => matchesAnyGlob(f, def.inputs));
    if (p.changedFiles.length > 0 && def.inputs !== undefined && def.inputs.length > 0 && matchingFiles.length === 0) {
      out.push({
        def,
        label,
        command: def.command,
        dir,
        skipReason: "no changed files match check inputs",
      });
      continue;
    }

    // Check capability requirements (`env:`, `tcp:`, `cmd:`) unless deferred until runner placement & deps install.
    if (!p.deferCapabilities) {
      let missingReq: string | null = null;
      for (const req of def.requires ?? []) {
        if (req.startsWith("env:")) {
          const rel = req.slice(4);
          if (!(await p.probe.fileExists(rel))) {
            missingReq = `missing env file ${rel}`;
            break;
          }
        } else if (req.startsWith("tcp:")) {
          const spec = req.slice(4);
          const at = spec.lastIndexOf(":");
          const host = at === -1 ? "127.0.0.1" : spec.slice(0, at);
          const port = Number(at === -1 ? spec : spec.slice(at + 1));
          if (!(await p.probe.tcpListening(host, port))) {
            missingReq = `service not reachable at ${host}:${port}`;
            break;
          }
        } else if (req.startsWith("cmd:")) {
          const bin = req.slice(4);
          if (!(await p.probe.hasCommand(bin))) {
            missingReq = `required tool "${bin}" not installed`;
            break;
          }
        }
      }
      if (missingReq !== null) {
        out.push({ def, label, command: def.command, dir, skipReason: `environment: ${missingReq}` });
        continue;
      }
    }

    const effectivePlatform: NodeJS.Platform =
      p.deferCapabilities && def.os !== undefined && def.os.length > 0 && !def.os.includes(p.probe.platform as CheckOs)
        ? def.os[0] === "win32"
          ? "win32"
          : "linux"
        : p.probe.platform;
    const quote = (s: string) => shellQuote(s, effectivePlatform);

    let command = def.command;
    const touchesManifest = matchingFiles.some((f) =>
      /(?:^|\/)(?:go\.mod|go\.sum|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|Cargo\.toml|Cargo\.lock|pyproject\.toml|uv\.lock|poetry\.lock|tsconfig(?:\.[^/]+)?\.json)$/.test(
        f.replace(/\\/g, "/"),
      ),
    );
    if (def.affectedCommand !== undefined && matchingFiles.length > 0 && !touchesManifest) {
      const targets = affectedTargetsForFiles(matchingFiles, p.knownUnitDirs);
      const existingFiles: string[] = [];
      for (const f of targets.files) {
        if (await p.probe.fileExists(f)) existingFiles.push(f);
      }
      const unitNames = targets.unitPaths
        .map((u) => p.unitNameByPath?.get(u))
        .filter((n): n is string => n !== undefined && n !== "");

      const safeForWin = (items: ReadonlyArray<string>): boolean =>
        effectivePlatform !== "win32" || items.every((s) => !UNSAFE_WIN32_SHELL_CHARS.test(s));

      const values: Record<string, string | null> = {
        unitPaths: targets.unitPaths.length > 0 && safeForWin(targets.unitPaths) ? targets.unitPaths.map(quote).join(" ") : null,
        unitNames: unitNames.length > 0 && safeForWin(unitNames) ? unitNames.map(quote).join(" ") : null,
        cargoPackages: unitNames.length > 0 && safeForWin(unitNames) ? unitNames.map((n) => `-p ${quote(n)}`).join(" ") : null,
        pnpmFilters:
          targets.unitPaths.length > 0 && safeForWin(targets.unitPaths)
            ? targets.unitPaths.map((u) => `--filter ${quote(`./${u}`)}`).join(" ")
            : null,
        dirs: targets.dirs.length > 0 && safeForWin(targets.dirs) ? targets.dirs.map(quote).join(" ") : null,
        files: existingFiles.length > 0 && safeForWin(existingFiles) ? existingFiles.map(quote).join(" ") : null,
      };

      const usedKeys = [...def.affectedCommand.matchAll(PLACEHOLDER_RE)].map((m) => m[1]!);
      const canSubstitute = usedKeys.length > 0 && usedKeys.every((k) => values[k] !== null && values[k] !== undefined);
      if (canSubstitute) {
        // Single-pass replacement guarantees substituted values are NEVER re-scanned as placeholders (B1).
        const expanded = def.affectedCommand.replace(PLACEHOLDER_RE, (_m, key: string) => values[key]!);
        // Runner RPC enforces a 4000-char limit (`MERGE_CHECK_KEY_MAX * 2`); fall back to plain `def.command` if exceeded.
        if (expanded.length <= WORKFLOW_COMMAND_MAX_LENGTH) {
          command = expanded;
        }
      }
    }

    out.push({ def, label, command, dir, skipReason: null });
  }
  return out;
};

/**
 * TanStack Source-inspired local exact reproduction command for any failed check, usable by an agent
 * or developer directly inside the card's worktree without round-tripping through the queue.
 */
export const buildLocalReproCommand = (p: {
  readonly worktree: string;
  readonly check: Pick<ResolvedWorkflowCheck, "command" | "dir">;
  readonly runId?: string;
  readonly platform?: NodeJS.Platform;
}): string => {
  const plat = p.platform ?? process.platform;
  const quote = (s: string) => shellQuote(s, plat);
  const cwd = p.check.dir === "" ? p.worktree : join(p.worktree, p.check.dir);
  const rel = relative(p.worktree, cwd);
  const targetDir = rel !== "" && rel !== "." ? cwd : p.worktree;
  if (plat === "win32") {
    const envPart = p.runId !== undefined ? `set AFTERMATH_RUN_ID=${quote(p.runId)} && ` : "";
    return `cd /d ${quote(targetDir)} && ${envPart}${p.check.command}`;
  }
  const envPart = p.runId !== undefined ? `AFTERMATH_RUN_ID=${quote(p.runId)} ` : "";
  return `cd ${quote(targetDir)} && ${envPart}${p.check.command}`;
};

/** Discovers immediate workspace/crate/package unit folders (language-agnostic). */
export const discoverUnitDirs = async (root: string): Promise<ReadonlyArray<string>> => {
  const candidates = ["packages", "apps", "crates", "services", "libs", "modules"];
  const dirs: string[] = [];
  for (const parent of candidates) {
    const entries = await readdir(join(root, parent), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") {
        dirs.push(`${parent}/${e.name}`);
      }
    }
  }
  return dirs.sort();
};

/** Discovers unit names from `package.json` or `Cargo.toml`, enforcing a strict safe-character allowlist. */
export const discoverUnitNames = async (
  root: string,
  unitDirs: ReadonlyArray<string>,
): Promise<ReadonlyMap<string, string>> => {
  const out = new Map<string, string>();
  for (const dir of unitDirs) {
    const pkgRaw = await readText(join(root, dir, "package.json"));
    if (pkgRaw !== null) {
      try {
        const parsed: unknown = JSON.parse(pkgRaw);
        if (isRecord(parsed) && typeof parsed.name === "string") {
          const clean = parsed.name.trim();
          if (SAFE_UNIT_NAME.test(clean)) {
            out.set(dir, clean);
            continue;
          }
        }
      } catch {
        // fall through to Cargo.toml
      }
    }
    const cargoRaw = await readText(join(root, dir, "Cargo.toml"));
    if (cargoRaw !== null) {
      const m = /^\[package\][\s\S]*?^\s*name\s*=\s*"([^"]+)"/m.exec(cargoRaw);
      const clean = m?.[1]?.trim();
      if (clean !== undefined && SAFE_UNIT_NAME.test(clean)) {
        out.set(dir, clean);
      }
    }
  }
  return out;
};
