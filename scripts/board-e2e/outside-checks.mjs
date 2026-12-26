// The checks a card's own sandbox blocks, run by the board's test turn (scripts/board-e2e.mjs)
// instead: the Test stage and `board_run_e2e` run outside the agent's sandbox, so they can do what
// the agent could not (harness 2026-12-15, "agents report the sandbox blocked something the task
// needs"):
//
// - the iPhone app: `xcodebuild` cannot nest its SwiftPM manifest sandbox inside the card's
//   seatbelt ("sandbox_apply: Operation not permitted"), the Swift macro plugin server fails
//   ("swift-plugin-server produced malformed response"), and CoreSimulatorService is unreachable.
//   A card that touches `apps/ios/**` gets the app built for the simulator; one that touches
//   AftermathKit also gets its `swift test`;
// - the cloud host's container smoke (`infra/cloud-host/smoke.sh`): the card's sandbox refuses the
//   Docker socket. A card that touches the image, the headless server, the own-server CLI or the
//   Linux suite sandbox (bubblewrap, only runnable in the container here) gets the smoke.
//
// Each check is one result of the report, like the packaging externals check: a failure fails the
// card like a failed test. A check whose tool is missing here (no Docker running, no Xcode) or that
// the suite's own sandbox blocks (the project runs its suite sandboxed) is listed as not run, with
// the reason, and never counts against the card. Each runs within its own time limit, which the
// run asks the board to reserve up front (`outsideChecksReserveMs`). The board caps the reserve
// (`RESERVE_MAX_MS`), so checks that ask for more than that shorten the tests' time.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LINUX, MAC, OS_NAMES } from "../../e2e/helpers/platforms.mjs";
import { deviceHelperPackagesArgs, packagesArgs, prepareDeviceHelperPackages, prepareSwiftPackages } from "./swiftpm-cache.mjs";
import { signalPids, treeOf } from "./tree.mjs";

const MIN = 60_000;
/** How much of a failed check's output its result carries. */
const TAIL_LINES = 40;
/** After the limit's SIGTERM, how long before SIGKILL. */
const KILL_GRACE_MS = 10_000;
/** A tool probe (`docker info`, `xcrun`) gives up after this. */
const PROBE_MS = 30_000;
/** After the check's process exits (or is killed), how long its output may still arrive. */
const DRAIN_MS = 5_000;
/** One cleanup step (`docker rm`, `docker image rm`) gives up after this. */
const CLEANUP_MS = 60_000;

const IOS_PROJECT = "apps/ios/Aftermath.xcodeproj";
const KIT_PACKAGE = "apps/ios/AftermathKit";
const DEVICE_HELPER_PACKAGE = "apps/device-helper";

/** What a check needs on the machine that runs the suite. */
export const NEEDS = {
  xcode: "xcode",
  docker: "docker",
  /** A local `actionlint`, else Docker for its image. */
  actionlint: "actionlint",
};

/**
 * The OSes a check proves something on (AFT-631): Xcode's checks need macOS; the cloud host's
 * smoke (a Linux image) and actionlint run anywhere their tool does. A check is never run on an OS
 * it does not list: it is listed as not run, with why (`wrongOsReason`).
 */
export const MAC_ONLY = Object.freeze([MAC]);
export const ANY_OS = Object.freeze([MAC, LINUX]);

/** Why `check` is not run on `os`, or null when it may be. */
export function wrongOsReason(check, os) {
  if (check.os.includes(os)) return null;
  return `needs ${check.os.map((o) => OS_NAMES[o] ?? o).join(" or ")}; not run on this ${OS_NAMES[os] ?? os} machine`;
}

/**
 * The checks, in the order they run. `os`: where it may run. `triggers`: the changed paths that call for it.
 * `command(scratch)`: the program and its arguments (`scratch`: a temp dir of its own, removed after).
 */
export const OUTSIDE_CHECKS = [
  {
    id: "ios-simulator-build",
    os: MAC_ONLY,
    title: "iPhone app builds for the simulator (xcodebuild)",
    file: IOS_PROJECT,
    needs: NEEDS.xcode,
    limitMs: 20 * MIN,
    // How the build gets its packages (AFT-623) is checked by the build itself.
    triggers: [/^apps\/ios\//, /^scripts\/board-e2e\/swiftpm-cache\.mjs$/],
    command: (scratch) => [
      "xcodebuild",
      [
        "build",
        "-project",
        IOS_PROJECT,
        "-scheme",
        "Aftermath",
        "-configuration",
        "Debug",
        "-sdk",
        "iphonesimulator",
        "-destination",
        "generic/platform=iOS Simulator",
        "-derivedDataPath",
        join(scratch, "DerivedData"),
        // AFT-623: the packages from the shared cache's copy (`prepare`), never fetched.
        ...packagesArgs(join(scratch, "SourcePackages")),
      ],
    ],
    // AFT-623: the Test stage has no DNS, and a fresh DerivedData fetched the packages (Phosphor's
    // `core` submodule) every run. Copies the shared, pre-resolved cache in first.
    prepare: ({ root, scratch }) => prepareSwiftPackages({ root, dest: join(scratch, "SourcePackages") }),
  },
  {
    id: "aftermathkit-swift-test",
    os: MAC_ONLY,
    title: "AftermathKit unit tests (swift test)",
    file: `${KIT_PACKAGE}/Package.swift`,
    needs: NEEDS.xcode,
    limitMs: 15 * MIN,
    triggers: [/^apps\/ios\/AftermathKit\//],
    command: (scratch) => ["swift", ["test", "--package-path", KIT_PACKAGE, "--scratch-path", join(scratch, "build")]],
  },
  {
    id: "device-helper-swift-build",
    os: MAC_ONLY,
    title: "Device helper and computer-use bundle (swift build)",
    file: `${DEVICE_HELPER_PACKAGE}/Package.swift`,
    needs: NEEDS.xcode,
    limitMs: 15 * MIN,
    triggers: [/^apps\/device-helper\//],
    command: (scratch) => [
      "swift",
      [
        "build",
        "-c",
        "release",
        "--arch",
        "arm64",
        "--package-path",
        DEVICE_HELPER_PACKAGE,
        // Pre-resolved from the verified shared cache (`prepare`), never fetched in the offline Test stage.
        ...deviceHelperPackagesArgs(join(scratch, "build")),
      ],
    ],
    prepare: ({ root, scratch }) => prepareDeviceHelperPackages({ root, dest: join(scratch, "build") }),
  },
  {
    id: "cloud-host-smoke",
    os: ANY_OS,
    title: "cloud host smoke in Docker (infra/cloud-host/smoke.sh)",
    file: "infra/cloud-host/smoke.sh",
    needs: NEEDS.docker,
    limitMs: 30 * MIN,
    triggers: [
      /^infra\/cloud-host\//,
      /^packages\/server\/src\/cli\//,
      /^packages\/server\/src\/headless\//,
      /^packages\/server\/src\/sandbox\/suite-sandbox\.ts$/,
    ],
    command: () => ["sh", ["infra/cloud-host/smoke.sh"]],
    // Review: smoke.sh's default tag is shared, so a parallel card's build could re-point it under
    // this run's `docker run`s. Its own tag, container and volume per run.
    env: (runId) => smokeNames(runId),
    // Whatever a stopped or failed run left (a TERM'd smoke never reaches its trap): the containers
    // of this run's images, its volume, its images (so the disk does not fill).
    cleanup: (runId) => {
      const { IMAGE, SMOKE_NAME, SMOKE_VOLUME } = smokeNames(runId);
      const images = [IMAGE, `${IMAGE}-build`];
      return [
        ["sh", ["-c", `ids=$(docker ps -aq ${images.map((i) => `--filter ancestor=${i}`).join(" ")}); [ -z "$ids" ] || docker rm -f $ids`]],
        ["docker", ["rm", "-f", SMOKE_NAME]],
        // smoke.sh's CLI stage makes `$VOLUME-cli` too.
        ["docker", ["volume", "rm", "-f", SMOKE_VOLUME, `${SMOKE_VOLUME}-cli`]],
        ["docker", ["image", "rm", "-f", ...images]],
      ];
    },
  },
  {
    // Harness 2026-12-15 (the release workflow card): no actionlint in the card's sandbox, and its
    // Docker image refused there. A local actionlint, else the pinned image, outside it.
    id: "actionlint",
    os: ANY_OS,
    title: "GitHub Actions workflows lint (actionlint)",
    file: ".github/workflows",
    needs: "actionlint",
    limitMs: 5 * MIN,
    triggers: [/^\.github\/workflows\/[^/]+\.ya?ml$/],
    command: () => [
      "sh",
      [
        "-c",
        `if command -v actionlint >/dev/null 2>&1; then exec actionlint; else exec docker run --rm -v "$PWD:/repo" -w /repo ${ACTIONLINT_IMAGE}; fi`,
      ],
    ],
  },
];

/** The actionlint image used when no local actionlint is installed (pinned: its findings are its rules). */
export const ACTIONLINT_IMAGE = "rhysd/actionlint:1.7.7";

/** The smoke's own names for one run (`runId`: lowercase letters, digits, dashes). */
export const smokeNames = (runId) => ({
  IMAGE: `aftermath-host:smoke-${runId}`,
  SMOKE_NAME: `aftermath-smoke-${runId}`,
  SMOKE_VOLUME: `aftermath-smoke-${runId}`,
});

const UNIT_TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;

/**
 * The checks the changed paths (worktree-relative, `/`-separated) call for, each with the paths
 * that brought it in (sorted). A TypeScript unit test brings nothing: it runs in the card's own
 * `vp test`.
 */
export function outsideChecksFor(paths, checks = OUTSIDE_CHECKS) {
  const out = [];
  for (const check of checks) {
    const because = paths.filter((p) => !UNIT_TEST.test(p) && check.triggers.some((re) => re.test(p))).sort();
    if (because.length > 0) out.push({ check, because });
  }
  return out;
}

/** What the board reserves up front for the checks: each one's time limit. */
export const outsideChecksReserveMs = (planned) => planned.reduce((ms, { check }) => ms + check.limitMs, 0);

/** Why a missing tool keeps a check from running here (the report's "not run: …"). */
export const MISSING = {
  [NEEDS.xcode]: "Xcode is not available on the machine that ran the tests (xcrun finds no iphonesimulator SDK)",
  [NEEDS.docker]:
    "Docker is not reachable on the machine that ran the tests (`docker info` failed: Docker is not running, or the suite runs in a sandbox)",
  [NEEDS.actionlint]:
    "neither actionlint nor Docker is available on the machine that ran the tests (install actionlint, or start Docker for its image)",
};

/**
 * What the suite's own sandbox refuses (a project that runs its suite sandboxed), as the tools
 * say it: such a run proves nothing about the change, so it is not run, never failed.
 * `SEATBELT_REFUSED` says a seatbelt is there on its own (only a nested sandbox prints it).
 * Review: the others are also printed with nothing sandboxed (CoreSimulator after an Xcode update,
 * a broken macro, a user outside the docker group), so they count only when the suite is known to
 * run sandboxed (`runsSandboxed`); else a failed build with that line stays failed.
 */
export const SEATBELT_REFUSED = /sandbox_apply: Operation not permitted/;
const SANDBOX_REFUSED_WHEN_SANDBOXED = [
  /swift-plugin-server produced malformed response/,
  /CoreSimulatorService connection (became invalid|interrupted)/,
  /permission denied while trying to connect to the Docker daemon/,
];

/** Whether the output says the suite's sandbox refused the check (`sandboxed`: the suite runs in one). */
export const sandboxRefused = (text, sandboxed) =>
  SEATBELT_REFUSED.test(text) || (sandboxed && SANDBOX_REFUSED_WHEN_SANDBOXED.some((re) => re.test(text)));

/**
 * Whether this process runs in a macOS seatbelt: `sandbox-exec` cannot apply a profile inside one
 * ("sandbox_apply: Operation not permitted"), and applies the allow-all one outside. Elsewhere (no
 * seatbelt) false.
 */
export function runsSandboxed({ platform = process.platform, run = spawnSync } = {}) {
  if (platform !== "darwin") return false;
  const r = run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
    encoding: "utf8",
    timeout: PROBE_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return r.status !== 0 && SEATBELT_REFUSED.test(`${r.stdout ?? ""}${r.stderr ?? ""}`);
}
export const SANDBOX_BLOCKED_REASON =
  "the suite's sandbox blocked it: turn on \"Run the test suite outside the sandbox\" (Board → Tests)";

const tailOf = (output) => String(output ?? "").trimEnd().split("\n").slice(-TAIL_LINES).join("\n");

/**
 * One `report-1` result for a check's outcome. `skipped`: why it could not run here (listed, never
 * counted); else `exit` (null: it could not start, or its time ran out: `timedOut`). `sandboxed`:
 * the suite runs in a sandbox (`runsSandboxed`).
 */
export function outsideCheckResult(check, { skipped = null, exit = null, output = "", timedOut = false, sandboxed = false }) {
  const base = { titlePath: [check.title], file: check.file, check: true };
  // Review: a check not run is a skipped result the Tests tab lists with its reason (never
  // `selected: false`: the board drops those), plus a report note (`notRunNote`).
  if (skipped !== null) return { ...base, status: "skipped", attempts: [{ error: { message: `not run: ${skipped}` } }] };
  const text = String(output ?? "");
  if (exit !== 0 && sandboxRefused(text, sandboxed))
    return { ...base, status: "skipped", attempts: [{ error: { message: `not run: ${SANDBOX_BLOCKED_REASON}\n\n${tailOf(text)}` } }] };
  if (exit === 0) return { ...base, status: "passed", attempts: [{}] };
  const why = timedOut
    ? `ran out of its ${Math.round(check.limitMs / MIN)} min`
    : `exited ${exit ?? "without starting"}`;
  return {
    ...base,
    status: timedOut ? "timed-out" : "failed",
    attempts: [{ error: { message: `${check.command("<scratch>")[0]} ${why}\n\n${tailOf(text)}` } }],
  };
}

/** The report's note for a check that was not run (null when it ran): its title and why, first line. */
export function notRunNote(result) {
  if (result.status !== "skipped") return null;
  const why = String(result.attempts?.[0]?.error?.message ?? "not run").split("\n")[0];
  return `Check ${result.titlePath.join(" › ")} ${why}: this change's check did not run, so it is unchecked.`;
}

/**
 * The env var the board's run tells its suite the smoke's run ids in (comma-separated), so the
 * leftovers e2e test looks at this run's own Docker names only.
 */
export const SMOKE_RUNS_ENV = "AFTERMATH_E2E_SMOKE_RUNS";

/**
 * The env var the board's run tells its suite the outside checks' ids in (comma-separated): the
 * iPhone build test runs only on a run whose change called for that check (review: a whole-suite
 * run with no iOS change spent up to 20 min of a lane on it).
 */
export const OUTSIDE_CHECKS_ENV = "AFTERMATH_E2E_OUTSIDE_CHECKS";

/** A fresh run id: lowercase letters, digits and dashes (a Docker tag and a name). */
export const newRunId = () => `${process.pid}-${Date.now().toString(36)}`;

/** Whether the tool a check needs is there (Xcode's simulator SDK, a reachable Docker daemon). */
export function toolAvailable(needs, { platform = process.platform, probe = probeCommand } = {}) {
  if (needs === NEEDS.xcode) return platform === "darwin" && probe("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"]);
  if (needs === NEEDS.docker) return probe("docker", ["info", "--format", "{{.ServerVersion}}"]);
  if (needs === NEEDS.actionlint) return probe("actionlint", ["-version"]) || probe("docker", ["info", "--format", "{{.ServerVersion}}"]);
  return false;
}

function probeCommand(command, args) {
  const r = spawnSync(command, args, { encoding: "utf8", timeout: PROBE_MS, stdio: ["ignore", "pipe", "pipe"] });
  return r.error === undefined && r.status === 0;
}

/**
 * Runs one check in `root` within its time limit, its output echoed and kept; resolves with what
 * `outsideCheckResult` takes, or `{ harnessError }` when the harness could not prepare it.
 */
export function runOutsideCheck(
  check,
  {
    root,
    available = toolAvailable,
    killGraceMs = KILL_GRACE_MS,
    drainMs = DRAIN_MS,
    runId = newRunId(),
    cleanupRun = runCleanup,
    platform = process.platform,
  },
) {
  const wrongOs = wrongOsReason(check, platform);
  // Listed as not run; the run then fails on it (`wrongOsResult` in select.mjs), never passes.
  if (wrongOs !== null) return Promise.resolve({ skipped: wrongOs, wrongOs: true });
  if (!available(check.needs)) return Promise.resolve({ skipped: MISSING[check.needs] });
  const scratch = mkdtempSync(join(tmpdir(), `board-e2e-${check.id}-`));
  // What the check needs before it runs (the iPhone build: its Swift packages, AFT-623). What the
  // harness could not provide is no failure of the card: `harnessError` (board-e2e.mjs ends the run
  // as a harness error, no round spent), or not run when the suite's own seatbelt refused it.
  let prepared;
  try {
    prepared = check.prepare?.({ root, scratch }) ?? {};
  } catch (e) {
    prepared = { error: `could not prepare it: ${e?.message ?? e}` };
  }
  if (prepared.error !== undefined) {
    rmSync(scratch, { recursive: true, force: true });
    if (SEATBELT_REFUSED.test(prepared.output ?? "")) return Promise.resolve({ skipped: SANDBOX_BLOCKED_REASON });
    return Promise.resolve({ harnessError: `${check.title}: ${prepared.error}` });
  }
  const [command, args] = check.command(scratch);
  const env = check.env?.(runId) ?? {};
  console.log(`\n$ ${[...Object.entries(env).map(([k, v]) => `${k}=${v}`), command, ...args].join(" ")}`);
  return new Promise((done) => {
    let output = "";
    let timedOut = false;
    let exitCode = null;
    const keep = (chunk) => {
      process.stdout.write(chunk);
      output = `${output}${chunk}`.slice(-256 * 1024);
    };
    const child = spawn(command, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr.setEncoding("utf8").on("data", keep);
    let finished = false;
    const timers = [];
    const later = (ms, fn) => timers.push(setTimeout(fn, ms));
    const finish = (exit, extra = "") => {
      // A spawn error can be followed by `close`, and `exit` by `close`: one outcome.
      if (finished) return;
      finished = true;
      for (const t of timers) clearTimeout(t);
      // A grandchild that outlived the stop may still hold the pipes: let go of them.
      child.stdout.destroy();
      child.stderr.destroy();
      rmSync(scratch, { recursive: true, force: true });
      for (const step of check.cleanup?.(runId) ?? []) cleanupRun(step, root);
      done({ exit: timedOut ? null : exit, output: `${output}${extra}`, timedOut });
    };
    // Review: the limit stops the whole tree. smoke.sh traps TERM and waits for its foreground
    // `docker` before acting on it, and a SIGKILL to `sh` alone left the docker client running with
    // the pipes open, so the check never ended. The tree is taken when the stop begins (a child its
    // killed parent leaves to pid 1 is still in it); the SIGKILL adds what started since.
    later(check.limitMs, () => {
      timedOut = true;
      console.log(`board-e2e: ${check.title} ran out of its ${Math.round(check.limitMs / MIN)} min; stopping it`);
      const tree = treeOf(child.pid);
      signalPids(tree, "SIGTERM");
      later(killGraceMs, () => {
        signalPids([...new Set([...treeOf(child.pid), ...tree])], "SIGKILL");
        // Whatever still holds the pipes, the check is over.
        later(drainMs, () => finish(null));
      });
    });
    child.on("error", (e) => finish(null, String(e)));
    // `close` waits for every holder of the pipes; `exit` is the check's own end. After it, the
    // output still in flight gets `drainMs`.
    child.on("exit", (code) => {
      exitCode = code;
      later(drainMs, () => finish(exitCode));
    });
    child.on("close", (code) => finish(code ?? exitCode));
  });
}


/** One cleanup step, best effort: its failure (nothing left to remove) is no failure of the check. */
function runCleanup([command, args], root) {
  spawnSync(command, args, { cwd: root, stdio: "ignore", timeout: CLEANUP_MS });
}
