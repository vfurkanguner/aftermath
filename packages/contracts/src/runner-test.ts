import { type ColumnPlacement, type PlacementCandidate, qualifyMachine } from "./runner-machines.js";

/*
 * AFT-628: a card's Test run (and its pre-review `board_run_e2e` run) on a runner machine.
 *
 * The board stays on the project's machine. When the project's Test column is placed on other
 * machines (AFT-627), the board picks one that qualifies (`pickTestRunner`), sends it the exact
 * commit (a git bundle) and a job (`RunnerSuiteJob`) over the paired link (`RUNNER_SUITE_PATH`,
 * signed like every request on it), and the runner:
 *
 * 1. takes one of its own test slots (a second machine adds capacity, never shares this Mac's);
 * 2. prepares the tree: its mirror of the project fetches the bundle, a worktree is checked out at
 *    the card's base commit, the declared worktree files are written (AFT-596), the project's
 *    worktree setup runs there (owner's code only, as on this Mac), the dependencies are installed
 *    from the lockfile, then the card's commit is checked out (a lockfile the card changed is
 *    installed again, scripts off);
 * 3. runs the suite under its own platform's sandbox (seatbelt on macOS, bubblewrap on Linux);
 * 4. answers the outcome, the report files and the screenshots (`RunnerSuiteAnswer`).
 *
 * A lost link, a runner that cannot take the job, or a tree it cannot prepare is the harness's
 * failure (no round spent), and the board may run the suite on this Mac instead
 * (`runnerFallsBack`). Browser-safe: types, constants and pure functions only.
 */

/** The runner's route (POST, signed): the job's JSON line, a newline, then the git bundle. */
export const RUNNER_SUITE_PATH = "/runner/suite";
/** The longest job line the runner reads before the bundle. */
export const RUNNER_JOB_MAX_BYTES = 4 * 1024 * 1024;
/** The largest bundle the runner accepts. */
export const RUNNER_BUNDLE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** The largest answer the board reads (report, HTML report and screenshots, base64). */
export const RUNNER_ANSWER_MAX_BYTES = 256 * 1024 * 1024;
/** One kept file in an answer at most (bigger ones are left out). */
export const RUNNER_FILE_MAX_BYTES = 32 * 1024 * 1024;
/** At most this many files come back (the report, its HTML and the screenshots). */
export const RUNNER_FILES_MAX = 120;
/** The runner's longest wait for one of its test slots before it refuses the job. */
export const RUNNER_SLOT_WAIT_MS = 15 * 60_000;
/** The answer streams a progress line this often, so a lost link is seen as one. */
export const RUNNER_HEARTBEAT_MS = 15_000;
/** No line from the runner for this long: the link is lost. */
export const RUNNER_SILENT_MS = 90_000;

/** A gitignored file the project declares for its worktrees (AFT-596), with its content. */
export interface RunnerWorktreeFile {
  /** Relative to the worktree root, `/`-separated, no `..`. */
  readonly path: string;
  /** Base64. */
  readonly content: string;
  readonly mode: number;
}

/** What the board asks a runner to run. */
export interface RunnerSuiteJob {
  /** The board's run id (the runner's report folder and its logs). */
  readonly runId: string;
  /** The project as the board names it (the runner's mirror is kept per project). */
  readonly projectId: string;
  readonly projectName: string;
  /** The card's commit (what the suite runs on) and its base (where the setup runs). */
  readonly sha: string;
  readonly baseSha: string;
  /** The e2e folder, relative to the repository root ("" for the root). */
  readonly suiteDir: string;
  /** The suite command, as on this Mac (`SuiteSpec.command`). */
  readonly command: string;
  readonly timeoutMs: number;
  readonly app: { readonly command: string; readonly url: string } | null;
  /** The suite runs under the runner's sandbox (its card's turn was sandboxed). */
  readonly sandboxed: boolean;
  /** The project's worktree setup command ("" none). */
  readonly setupCommand: string;
  readonly worktreeFiles: ReadonlyArray<RunnerWorktreeFile>;
  /** The project's declared services (AFT-596, one per line), checked on the runner before the suite. */
  readonly services: string;
  /** Extra env for the suite (`SuiteSpec.extraEnv` and `projectEnv`). */
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly projectEnv: Readonly<Record<string, string>>;
  readonly idleMs: number | null;
  /** A pre-review run: every screenshot is kept. */
  readonly keepAllScreenshots: boolean;
  /** `SuiteSpec.testInstructions` / `repeatTests`, as JSON the runner passes through. */
  readonly testInstructions: unknown;
  readonly repeatTests: unknown;
}

/** A file of the kept report, relative to the report folder, base64. */
export interface RunnerFile {
  readonly path: string;
  readonly content: string;
}

/** What the runner answers: its outcome (a `SuiteOutcome` as JSON) and the report's files. */
export type RunnerSuiteAnswer =
  | {
      readonly kind: "ran";
      readonly runner: string;
      /** The suite's outcome as the runner's `runSuite` returned it (paths relative to the report folder). */
      readonly outcome: unknown;
      readonly files: ReadonlyArray<RunnerFile>;
    }
  /** The runner could not run it (slots, prepare, refusal): the harness's, never the card's. */
  | { readonly kind: "refused"; readonly runner: string; readonly stage: RunnerStage; readonly message: string };

/** Where a runner job stopped short of running the suite. */
export const RUNNER_STAGES = ["link", "slot", "fetch", "checkout", "files", "setup", "install", "services", "run"] as const;
export type RunnerStage = (typeof RUNNER_STAGES)[number];

export const RUNNER_STAGE_COPY: Readonly<Record<RunnerStage, string>> = {
  link: "the link to the runner was lost",
  slot: "the runner had no free test slot",
  fetch: "the runner could not take the card's commit",
  checkout: "the runner could not check the commit out",
  files: "the runner could not write the project's worktree files",
  setup: "the project's worktree setup failed on the runner",
  install: "the runner could not install the dependencies",
  services: "the project's services are not reachable on the runner",
  run: "the runner could not start the suite",
};

/** The harness error's words when a runner job did not run the suite. */
export const runnerRefusedCopy = (runner: string, stage: RunnerStage, message: string): string => {
  const head = `Test on ${runner}: ${RUNNER_STAGE_COPY[stage]}`;
  return message.trim() === "" ? head : `${head}: ${message.trim()}`;
};

/** The card's activity line when its suite goes to a runner. */
export const runnerStartLine = (runner: string): string => `Test (e2e): runs on ${runner}`;
/** …and when a runner could not run it and this Mac runs it instead. */
export const runnerFallbackLine = (runner: string, stage: RunnerStage): string =>
  `Test (e2e): ${RUNNER_STAGE_COPY[stage]} (${runner}); runs on this Mac instead`;

/** No machine of the placement qualifies now, and this Mac runs it instead. */
export const runnerNoneLine = (why: string): string => `Test (e2e): no runner machine qualifies now (${why}); runs on this Mac instead`;
/** …and this Mac may not run it either: the harness's error. */
export const runnerNoneCopy = (why: string): string => `Test: no runner machine qualifies now and this Mac may not run it: ${why}`;

// ---------------------------------------------------------------- choosing a runner

/** A candidate as the board knows it now, with the test slots it last said were free. */
export interface RunnerCandidate extends PlacementCandidate {
  readonly freeSlots: number | null;
}

export type RunnerChoice =
  /** The suite runs on this Mac (the default, or this Mac qualifies and is the better choice). */
  | { readonly kind: "this-mac" }
  | { readonly kind: "runner"; readonly machineId: string; readonly name: string }
  /** No machine qualifies now (the reasons per machine, ready to show). */
  | { readonly kind: "none"; readonly why: string };

/**
 * Which machine runs a card's suite, from the project's Test placement and what each machine said
 * it can run. `this-mac` placement (the default) is this Mac without asking anything. Otherwise
 * the qualifying machines are ranked: another machine with free test slots first (most free
 * first; it adds capacity), then this Mac if it qualifies, then another machine whose free slots
 * are unknown or none (it queues the job on its own slots). `requiredOs` narrows the placement's
 * OSes (a project whose suite runs only on macOS: Aftermath's own Electron suite).
 */
export const pickTestRunner = (
  placement: ColumnPlacement,
  candidates: ReadonlyArray<RunnerCandidate>,
  requiredOs: ReadonlyArray<string> = [],
): RunnerChoice => {
  if (placement.scope === "this-mac") return { kind: "this-mac" };
  const narrowed: ColumnPlacement =
    requiredOs.length === 0
      ? placement
      : {
          ...placement,
          os: (placement.os.length === 0 ? requiredOs : placement.os.filter((os) => requiredOs.includes(os))) as ColumnPlacement["os"],
        };
  // Every OS the placement allows was ruled out by the project's own requirement.
  if (requiredOs.length > 0 && narrowed.os.length === 0) return { kind: "none", why: `This project's suite runs only on ${requiredOs.join(" or ")}` };
  const judged = candidates.map((c) => ({ c, q: qualifyMachine(narrowed, c) }));
  const ok = judged.filter((j) => j.q.qualifies).map((j) => j.c);
  if (ok.length === 0) {
    const why = judged.map((j) => `${j.c.name}: ${j.q.reasons.join(", ")}`).join("; ");
    return { kind: "none", why: why === "" ? "No machine is set up" : why };
  }
  const others = ok.filter((c) => !c.isThisMac);
  const free = others.filter((c) => (c.freeSlots ?? 0) > 0).sort((a, b) => (b.freeSlots ?? 0) - (a.freeSlots ?? 0));
  if (free[0] !== undefined) return { kind: "runner", machineId: free[0].id, name: free[0].name };
  if (ok.some((c) => c.isThisMac)) return { kind: "this-mac" };
  const any = others[0]!;
  return { kind: "runner", machineId: any.id, name: any.name };
};

/**
 * Whether a runner job that did not run the suite may run on this Mac instead: only when this
 * Mac may run the column too (it qualifies, or the placement lists no OS or need it lacks), and
 * never when the project's suite needs an OS this Mac is not.
 */
export const runnerFallsBack = (placement: ColumnPlacement, thisMac: PlacementCandidate, requiredOs: ReadonlyArray<string> = []): boolean => {
  if (requiredOs.length > 0 && thisMac.capabilities !== undefined && !requiredOs.includes(thisMac.capabilities.os)) return false;
  // "this-mac" never sends a job; "chosen" without this Mac still may fall back: the harness
  // failed, the card's suite is better run here than not at all, unless this Mac cannot (OS).
  const asAny: ColumnPlacement = { ...placement, scope: "any" };
  return qualifyMachine(asAny, { ...thisMac, reachable: true }).qualifies || thisMac.capabilities === undefined;
};

/** A path a job or answer names: relative, `/`-separated, no `..`, no empty or absolute part. */
export const safeRelativePath = (path: string): boolean => {
  if (path === "" || path.length > 1024 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
};

/** A job line decoded loosely (anything malformed: null). */
export const decodeRunnerJob = (value: unknown): RunnerSuiteJob | null => {
  const v = value as Record<string, unknown> | null;
  if (v === null || typeof v !== "object") return null;
  const str = (k: string): string | null => (typeof v[k] === "string" ? (v[k] as string) : null);
  const sha = /^[0-9a-f]{40,64}$/;
  const record = (k: string): Record<string, string> | null => {
    const r = v[k];
    if (r === null || typeof r !== "object" || Array.isArray(r)) return null;
    const out: Record<string, string> = {};
    for (const [key, val] of Object.entries(r as Record<string, unknown>)) {
      if (typeof val !== "string") return null;
      out[key] = val;
    }
    return out;
  };
  const runId = str("runId");
  const projectId = str("projectId");
  const projectName = str("projectName");
  const head = str("sha");
  const base = str("baseSha");
  const suiteDir = str("suiteDir");
  const command = str("command");
  const setupCommand = str("setupCommand");
  const extraEnv = record("extraEnv");
  const projectEnv = record("projectEnv");
  if (runId === null || !/^[A-Za-z0-9_-]{1,128}$/.test(runId)) return null;
  if (projectId === null || !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)) return null;
  if (projectName === null || head === null || !sha.test(head) || base === null || !sha.test(base)) return null;
  if (suiteDir === null || (suiteDir !== "" && !safeRelativePath(suiteDir))) return null;
  if (command === null || command.trim() === "" || setupCommand === null || extraEnv === null || projectEnv === null) return null;
  const timeoutMs = v["timeoutMs"];
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  const idle = v["idleMs"];
  const app = v["app"] as { command?: unknown; url?: unknown } | null | undefined;
  const files = Array.isArray(v["worktreeFiles"]) ? (v["worktreeFiles"] as unknown[]) : null;
  if (files === null) return null;
  const worktreeFiles: RunnerWorktreeFile[] = [];
  for (const f of files) {
    const file = f as { path?: unknown; content?: unknown; mode?: unknown } | null;
    if (file === null || typeof file !== "object" || typeof file.path !== "string" || !safeRelativePath(file.path)) return null;
    if (typeof file.content !== "string") return null;
    worktreeFiles.push({ path: file.path, content: file.content, mode: typeof file.mode === "number" ? file.mode & 0o777 : 0o600 });
  }
  return {
    runId,
    projectId,
    projectName: projectName.slice(0, 200),
    sha: head,
    baseSha: base,
    suiteDir,
    command,
    timeoutMs,
    app: app !== null && typeof app === "object" && typeof app.command === "string" && typeof app.url === "string" ? { command: app.command, url: app.url } : null,
    sandboxed: v["sandboxed"] === true,
    setupCommand,
    worktreeFiles,
    services: typeof v["services"] === "string" ? (v["services"] as string).slice(0, 16_000) : "",
    extraEnv,
    projectEnv,
    idleMs: typeof idle === "number" && Number.isFinite(idle) && idle > 0 ? idle : null,
    keepAllScreenshots: v["keepAllScreenshots"] === true,
    testInstructions: v["testInstructions"] ?? null,
    repeatTests: v["repeatTests"] ?? null,
  };
};

/** An answer decoded loosely (anything malformed: null); files with unsafe paths are dropped. */
export const decodeRunnerAnswer = (value: unknown): RunnerSuiteAnswer | null => {
  const v = value as Record<string, unknown> | null;
  if (v === null || typeof v !== "object") return null;
  const runner = typeof v["runner"] === "string" ? (v["runner"] as string).slice(0, 200) : "the runner";
  if (v["kind"] === "refused") {
    const stage = v["stage"];
    if (typeof stage !== "string" || !(RUNNER_STAGES as ReadonlyArray<string>).includes(stage)) return null;
    return { kind: "refused", runner, stage: stage as RunnerStage, message: typeof v["message"] === "string" ? (v["message"] as string).slice(0, 4000) : "" };
  }
  if (v["kind"] !== "ran" || v["outcome"] === null || typeof v["outcome"] !== "object") return null;
  const files = (Array.isArray(v["files"]) ? (v["files"] as unknown[]) : [])
    .flatMap((f) => {
      const file = f as { path?: unknown; content?: unknown } | null;
      return file !== null && typeof file === "object" && typeof file.path === "string" && safeRelativePath(file.path) && typeof file.content === "string"
        ? [{ path: file.path, content: file.content }]
        : [];
    })
    .slice(0, RUNNER_FILES_MAX);
  return { kind: "ran", runner, outcome: v["outcome"], files };
};
