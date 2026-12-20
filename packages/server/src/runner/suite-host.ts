import { execFile } from "node:child_process";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import {
  RUNNER_FILE_MAX_BYTES,
  RUNNER_FILES_MAX,
  type RunnerFile,
  type RunnerStage,
  type RunnerSuiteAnswer,
  type RunnerSuiteJob,
  type SandboxPolicy,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { detectPackageManager, doctorCommand } from "../kanban/e2e-config.js";
import { type CheckOutcome, runGroup, tailLines } from "../kanban/merge-checks.js";
import { childEnv, KEEP_ALL_SCREENSHOTS, type SuiteOutcome, type SuiteSpec } from "../kanban/test-run.js";
import { servicesDown, servicesDownReason } from "../kanban/worktree-env.js";
import { runWorktreeSetup } from "../kanban/worktree-setup.js";

/*
 * AFT-628, the runner's side: one job from a board (`RunnerSuiteJob`, contracts/runner-test.ts).
 *
 * Its tree is its own, under `<root>` (the runner's data dir): a bare mirror per project
 * (`projects/<projectId>/mirror.git`) that keeps every commit a board sent it, and a detached
 * worktree per job (`work/<runId>`), removed with its report folder once the answer is built.
 * Order matters for whose code runs with the runner's own rights (as on the board's Mac, AFT-564):
 * the worktree setup and the install run on the card's base commit (the owner's code), then the
 * card's commit is checked out; a lockfile the card changed is installed again with its scripts
 * off. Only the suite runs the card's code, and under the runner's sandbox when the job says so
 * (seatbelt on macOS, bubblewrap on Linux: `runSuite`'s own `suiteSandboxFor`).
 *
 * Absolute paths never leave the runner: the outcome's report-folder paths are written as
 * `RUNNER_REPORT_DIR_TOKEN`, which the board replaces with its own report folder.
 */

/** Stands for the report folder in an answer's outcome (the board puts its own folder there). */
export const RUNNER_REPORT_DIR_TOKEN = "@@aftermath-runner-report@@";
/** The install's and git's longest time. */
const INSTALL_TIMEOUT_MS = 20 * 60_000;
const GIT_TIMEOUT_MS = 5 * 60_000;
/** The suite's own output folder, relative to its cwd (gitignored by nobody: the tree is thrown away). */
const OUTPUT_REL = ".aftermath-runner";
/** The ref namespace a board's bundle carries (`refs/aftermath/runner/<runId>` and `<runId>-base`). */
export const RUNNER_REF_PREFIX = "refs/aftermath/runner";

export interface RunnerDeps {
  /** The runner's data folder for jobs (`<dataDir>/runner`). */
  readonly root: string;
  /** This machine's name, as the board shows it. */
  readonly name: string;
  readonly runSuite: (spec: SuiteSpec) => Effect.Effect<SuiteOutcome>;
  /** One of this machine's own test slots; resolves with its release, or null when none came free in time. */
  readonly takeSlot: (runId: string) => Promise<(() => void) | null>;
  /** TEST seam: a command in the tree (setup and install); defaults to `/bin/sh -c` with the runner's env. */
  readonly runCommand?: (cwd: string, command: string, timeoutMs: number) => Effect.Effect<CheckOutcome>;
  readonly platform?: NodeJS.Platform;
}

const git = (cwd: string, args: ReadonlyArray<string>): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: error === null, out: error === null ? stdout.trim() : `${stderr}`.trim() }),
    );
  });

class Refused {
  constructor(
    readonly stage: RunnerStage,
    readonly message: string,
  ) {}
}

const refuse = (stage: RunnerStage, message: string) => Effect.fail(new Refused(stage, tailLines(message, 30)));

/** The install a lockfile asks for (frozen: never a lockfile the run changes), or null without one. */
export const installCommandFor = (manager: string, lockfile: string | null, ignoreScripts: boolean): string | null => {
  if (lockfile === null) return null;
  const scripts = ignoreScripts ? " --ignore-scripts" : "";
  switch (manager) {
    case "pnpm":
      return `pnpm install --frozen-lockfile${scripts}`;
    case "yarn":
      return `yarn install --frozen-lockfile${scripts}`;
    case "bun":
      return `bun install --frozen-lockfile${scripts}`;
    default:
      return `npm ci${scripts}`;
  }
};

/** The suite's sandbox on the runner: its own tree and temp folders writable, nothing else. */
export const runnerSandboxPolicy = (worktree: string, home: string): SandboxPolicy => ({
  allowWrite: [worktree, tmpdir(), "/tmp", "/private/tmp", join(home, ".cache"), join(home, "Library", "Caches")],
  denyWrite: [join(worktree, ".git")],
  denyRead: [join(home, ".ssh"), join(home, ".aws"), join(home, ".gnupg"), join(home, ".config", "gh"), join(home, ".netrc"), join(home, ".npmrc")],
  allowRead: [],
});

/** Every file under `dir` (relative, `/`-separated), the largest left out past the caps. */
export const reportFilesOf = async (dir: string): Promise<RunnerFile[]> => {
  const out: RunnerFile[] = [];
  const walk = async (at: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= RUNNER_FILES_MAX) return;
      const path = join(at, e.name);
      if (e.isDirectory()) await walk(path);
      else if (e.isFile()) {
        const size = (await stat(path)).size;
        if (size > RUNNER_FILE_MAX_BYTES) continue;
        out.push({ path: relative(dir, path).split(sep).join("/"), content: (await readFile(path)).toString("base64") });
      }
    }
  };
  await walk(dir);
  return out;
};

/** The outcome with the runner's report folder replaced by the token (deep, strings only). */
export const portableOutcome = (outcome: SuiteOutcome, reportDir: string): unknown =>
  JSON.parse(JSON.stringify(outcome).split(JSON.stringify(reportDir).slice(1, -1)).join(RUNNER_REPORT_DIR_TOKEN));

/**
 * Runs one job: the slot, the tree, the suite, the answer. Never fails: a stage it could not do is
 * `refused` (the board's harness error). `bundle` is the board's git bundle, already on disk.
 */
export const runRunnerJob = (deps: RunnerDeps, job: RunnerSuiteJob, bundle: string): Effect.Effect<RunnerSuiteAnswer> => {
  const mirror = join(deps.root, "projects", job.projectId, "mirror.git");
  const worktree = join(deps.root, "work", job.runId);
  const reportDir = join(deps.root, "reports", job.runId);
  const run = deps.runCommand ?? ((cwd: string, command: string, timeoutMs: number) => runGroup({ cwd, command, env: childEnv({ CI: "1" }), timeoutMs }));
  const commandOrRefuse = (stage: RunnerStage, cwd: string, command: string) =>
    run(cwd, command, INSTALL_TIMEOUT_MS).pipe(
      Effect.flatMap((o) => (o.kind === "passed" ? Effect.void : refuse(stage, `\`${command}\` ${o.timedOut ? "timed out" : `exited ${o.exitCode ?? "?"}`}\n${o.tail}`))),
    );
  const gitOrRefuse = (stage: RunnerStage, cwd: string, args: ReadonlyArray<string>) =>
    Effect.promise(() => git(cwd, args)).pipe(Effect.flatMap((r) => (r.ok ? Effect.succeed(r.out) : refuse(stage, r.out))));

  const body = Effect.gen(function* () {
    // 1. The tree: the mirror takes the bundle, a worktree at the base.
    yield* Effect.promise(() => mkdir(dirname(mirror), { recursive: true }));
    const isRepo = yield* Effect.promise(() => stat(join(mirror, "HEAD")).then(() => true, () => false));
    if (!isRepo) yield* gitOrRefuse("fetch", dirname(mirror), ["init", "--bare", "--quiet", mirror]);
    yield* gitOrRefuse("fetch", mirror, ["fetch", "--quiet", bundle, `+${RUNNER_REF_PREFIX}/*:${RUNNER_REF_PREFIX}/*`]);
    for (const sha of [job.sha, job.baseSha]) yield* gitOrRefuse("fetch", mirror, ["cat-file", "-e", `${sha}^{commit}`]);
    yield* Effect.promise(() => rm(worktree, { recursive: true, force: true }));
    yield* Effect.promise(() => mkdir(dirname(worktree), { recursive: true }));
    yield* gitOrRefuse("checkout", mirror, ["worktree", "add", "--detach", "--force", worktree, job.baseSha]);
    // 2. The declared worktree files (AFT-596), as the board's Mac has them.
    for (const f of job.worktreeFiles) {
      const path = join(worktree, ...f.path.split("/"));
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, Buffer.from(f.content, "base64"), { mode: f.mode });
          await chmod(path, f.mode);
        },
        catch: () => new Refused("files", f.path),
      });
    }
    // 3. The install from the lockfile, then the owner's setup, on the base commit. (The declared
    // files are gitignored, as node_modules is: the tree still reads as its base's to the setup.)
    const pm = yield* detectPackageManager(worktree);
    const install = installCommandFor(pm.name, pm.lockfile, false);
    if (install !== null) yield* commandOrRefuse("install", worktree, install);
    const setup = yield* runWorktreeSetup({
      worktree,
      command: job.setupCommand,
      baseSha: job.baseSha,
      run: (cwd, command) => run(cwd, command, INSTALL_TIMEOUT_MS),
      timeoutMs: INSTALL_TIMEOUT_MS,
    });
    if (setup.kind === "failed") return yield* refuse("setup", setup.reason);
    // 4. The card's commit; its own lockfile installed again with no scripts.
    yield* gitOrRefuse("checkout", worktree, ["checkout", "--quiet", "--detach", job.sha]);
    if (pm.lockfile !== null) {
      const same = yield* Effect.promise(() => git(worktree, ["diff", "--quiet", job.baseSha, job.sha, "--", pm.lockfile!]));
      if (!same.ok) yield* commandOrRefuse("install", worktree, installCommandFor(pm.name, pm.lockfile, true)!);
    }
    // 5. The project's services (AFT-596) must answer here, as on the board's Mac.
    const down = yield* servicesDown(job.services);
    if (down.length > 0) return yield* refuse("services", servicesDownReason(down));
    // 6. The suite, under this machine's sandbox when the job is sandboxed.
    const cwd = job.suiteDir === "" ? worktree : join(worktree, ...job.suiteDir.split("/"));
    const home = process.env["HOME"] ?? tmpdir();
    const spec: SuiteSpec = {
      cwd,
      command: job.command,
      outputRel: `${OUTPUT_REL}/${job.runId}`,
      reportDir,
      timeoutMs: job.timeoutMs,
      app: job.app,
      sandbox: job.sandboxed ? { policy: runnerSandboxPolicy(worktree, home), doctorCommand: yield* doctorCommand(cwd) } : null,
      extraEnv: job.extraEnv,
      projectEnv: job.projectEnv,
      ...(job.idleMs === null ? {} : { idleMs: job.idleMs }),
      ...(Array.isArray(job.testInstructions) ? { testInstructions: job.testInstructions as NonNullable<SuiteSpec["testInstructions"]> } : {}),
      ...(job.repeatTests !== null && typeof job.repeatTests === "object" ? { repeatTests: job.repeatTests as NonNullable<SuiteSpec["repeatTests"]> } : {}),
      ...(job.keepAllScreenshots ? { keepScreenshots: KEEP_ALL_SCREENSHOTS } : {}),
    };
    const outcome = yield* deps.runSuite(spec);
    const files = yield* Effect.promise(() => reportFilesOf(reportDir));
    return { kind: "ran", runner: deps.name, outcome: portableOutcome(outcome, reportDir), files } satisfies RunnerSuiteAnswer;
  });

  return Effect.gen(function* () {
    const release = yield* Effect.promise(() => deps.takeSlot(job.runId));
    if (release === null) return { kind: "refused", runner: deps.name, stage: "slot", message: "" } satisfies RunnerSuiteAnswer;
    return yield* body.pipe(
      Effect.catch((e: Refused) => Effect.succeed<RunnerSuiteAnswer>({ kind: "refused", runner: deps.name, stage: e.stage, message: e.message })),
      Effect.catchCause((cause) =>
        Effect.succeed<RunnerSuiteAnswer>({ kind: "refused", runner: deps.name, stage: "run", message: String(cause).slice(0, 500) }),
      ),
      Effect.ensuring(
        Effect.promise(async () => {
          release();
          await git(mirror, ["worktree", "remove", "--force", worktree]);
          await rm(worktree, { recursive: true, force: true }).catch(() => undefined);
          await rm(reportDir, { recursive: true, force: true }).catch(() => undefined);
          await git(mirror, ["worktree", "prune"]);
        }),
      ),
    );
  });
};
