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
// board reserves up front (`outsideChecksReserveMs`), so the tests keep their time.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MIN = 60_000;
/** How much of a failed check's output its result carries. */
const TAIL_LINES = 40;
/** After the limit's SIGTERM, how long before SIGKILL. */
const KILL_GRACE_MS = 10_000;
/** A tool probe (`docker info`, `xcrun`) gives up after this. */
const PROBE_MS = 30_000;

const IOS_PROJECT = "apps/ios/Aftermath.xcodeproj";
const KIT_PACKAGE = "apps/ios/AftermathKit";

/** What a check needs on the machine that runs the suite. */
export const NEEDS = {
  xcode: "xcode",
  docker: "docker",
};

/**
 * The checks, in the order they run. `triggers`: the changed paths that call for it.
 * `command(scratch)`: the program and its arguments (`scratch`: a temp dir of its own, removed after).
 */
export const OUTSIDE_CHECKS = [
  {
    id: "ios-simulator-build",
    title: "iPhone app builds for the simulator (xcodebuild)",
    file: IOS_PROJECT,
    needs: NEEDS.xcode,
    limitMs: 20 * MIN,
    triggers: [/^apps\/ios\//],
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
      ],
    ],
  },
  {
    id: "aftermathkit-swift-test",
    title: "AftermathKit unit tests (swift test)",
    file: `${KIT_PACKAGE}/Package.swift`,
    needs: NEEDS.xcode,
    limitMs: 15 * MIN,
    triggers: [/^apps\/ios\/AftermathKit\//],
    command: (scratch) => ["swift", ["test", "--package-path", KIT_PACKAGE, "--scratch-path", join(scratch, "build")]],
  },
  {
    id: "cloud-host-smoke",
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
  },
];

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
};

/**
 * What the suite's own sandbox refuses (a project that runs its suite sandboxed), as the tools
 * say it: such a run proves nothing about the change, so it is not run, never failed.
 */
const SANDBOX_REFUSED = [
  /sandbox_apply: Operation not permitted/,
  /swift-plugin-server produced malformed response/,
  /CoreSimulatorService connection (became invalid|interrupted)/,
  /permission denied while trying to connect to the Docker daemon/,
];
export const SANDBOX_BLOCKED_REASON =
  "the suite's sandbox blocked it: turn on \"Run the test suite outside the sandbox\" (Board → Tests)";

const tailOf = (output) => String(output ?? "").trimEnd().split("\n").slice(-TAIL_LINES).join("\n");

/**
 * One `report-1` result for a check's outcome. `skipped`: why it could not run here (listed, never
 * counted); else `exit` (null: it could not start, or its time ran out: `timedOut`).
 */
export function outsideCheckResult(check, { skipped = null, exit = null, output = "", timedOut = false }) {
  const base = { titlePath: [check.title], file: check.file, check: true };
  if (skipped !== null) return { ...base, selected: false, status: "skipped", attempts: [{ error: { message: `not run: ${skipped}` } }] };
  const text = String(output ?? "");
  if (exit !== 0 && SANDBOX_REFUSED.some((re) => re.test(text)))
    return { ...base, selected: false, status: "skipped", attempts: [{ error: { message: `not run: ${SANDBOX_BLOCKED_REASON}\n\n${tailOf(text)}` } }] };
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

/** Whether the tool a check needs is there (Xcode's simulator SDK, a reachable Docker daemon). */
export function toolAvailable(needs, { platform = process.platform, probe = probeCommand } = {}) {
  if (needs === NEEDS.xcode) return platform === "darwin" && probe("xcrun", ["--sdk", "iphonesimulator", "--show-sdk-path"]);
  if (needs === NEEDS.docker) return probe("docker", ["info", "--format", "{{.ServerVersion}}"]);
  return false;
}

function probeCommand(command, args) {
  const r = spawnSync(command, args, { encoding: "utf8", timeout: PROBE_MS, stdio: ["ignore", "pipe", "pipe"] });
  return r.error === undefined && r.status === 0;
}

/**
 * Runs one check in `root` within its time limit, its output echoed and kept; resolves with what
 * `outsideCheckResult` takes.
 */
export function runOutsideCheck(check, { root, available = toolAvailable }) {
  if (!available(check.needs)) return Promise.resolve({ skipped: MISSING[check.needs] });
  const scratch = mkdtempSync(join(tmpdir(), `board-e2e-${check.id}-`));
  const [command, args] = check.command(scratch);
  console.log(`\n$ ${[command, ...args].join(" ")}`);
  return new Promise((done) => {
    let output = "";
    let timedOut = false;
    const keep = (chunk) => {
      process.stdout.write(chunk);
      output = `${output}${chunk}`.slice(-256 * 1024);
    };
    const child = spawn(command, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr.setEncoding("utf8").on("data", keep);
    const timer = setTimeout(() => {
      timedOut = true;
      console.log(`board-e2e: ${check.title} ran out of its ${Math.round(check.limitMs / MIN)} min; stopping it`);
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref();
    }, check.limitMs);
    let finished = false;
    const finish = (exit, extra = "") => {
      // A spawn error can be followed by `close`: one outcome.
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      rmSync(scratch, { recursive: true, force: true });
      done({ exit: timedOut ? null : exit, output: `${output}${extra}`, timedOut });
    };
    child.on("error", (e) => finish(null, String(e)));
    child.on("close", (code) => finish(code));
  });
}
