/**
 * Harness 2026-12-15 ("agents report the sandbox blocked something the task needs"): a card's own
 * sandbox cannot build the iPhone app or reach Docker, so the board's E2E command runs those checks
 * outside it (`scripts/board-e2e/outside-checks.mjs`, before the tests). This spec checks what the
 * owner relies on, against the real module and, where the Mac has one, the real Docker:
 * - the two reporting cards' changes call for their checks (the release-identity card's Xcode
 *   project: the simulator build; the own-server CLI card's CLI and smoke script: the Docker smoke);
 * - a broken iPhone build fails the card even with a CoreSimulator or plugin-server line in its
 *   output, unless the suite really runs in a seatbelt (probed on this machine);
 * - a smoke stopped by its time limit, holding a container, volumes (the CLI stage's `-cli` one
 *   too) and an image of its run's own names, leaves none of them behind;
 * - after this run's own smoke check (it runs before the tests when smoke.sh or the CLI changed; the
 *   board names its runs in `AFTERMATH_E2E_SMOKE_RUNS`), no `aftermath-host:smoke-<run>*` image and
 *   no `aftermath-smoke-<run>*` container or volume of those runs is left.
 * - the board's iPhone check command builds the app for the simulator, and the built app and its
 *   notification extension carry the release ids (`co.getaftermath.ios…`): the build the
 *   release-identity card could not run in its sandbox.
 * The Docker tests skip themselves when the daemon does not answer (a sandboxed suite, no Docker);
 * the iPhone build without macOS and Xcode's simulator SDK, and on a run whose change did not call
 * for the iPhone check (`AFTERMATH_E2E_OUTSIDE_CHECKS`).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { needsMac } from "./helpers/platform";
import { repoRoot } from "./helpers/target";

type Check = {
  id: string;
  title: string;
  limitMs: number;
  needs: string;
  command: (scratch: string) => [string, string[]];
  env?: (runId: string) => Record<string, string>;
  cleanup?: (runId: string) => Array<[string, string[]]>;
  prepare?: (ctx: { root: string; scratch: string }) => { error?: string; output?: string };
};
type Outcome = { exit?: number | null; output?: string; timedOut?: boolean; skipped?: string };
type OutsideChecks = {
  OUTSIDE_CHECKS: Check[];
  outsideChecksFor: (paths: string[]) => Array<{ check: Check; because: string[] }>;
  smokeNames: (runId: string) => { IMAGE: string; SMOKE_NAME: string; SMOKE_VOLUME: string };
  runOutsideCheck: (check: Check, opts: { root: string; available?: () => boolean; runId?: string; killGraceMs?: number; drainMs?: number }) => Promise<Outcome>;
  outsideCheckResult: (check: Check, outcome: Outcome & { sandboxed?: boolean }) => { status: string; attempts: Array<{ error?: { message: string } }> };
  toolAvailable: (needs: string) => boolean;
  runsSandboxed: () => boolean;
  SANDBOX_BLOCKED_REASON: string;
  OUTSIDE_CHECKS_ENV: string;
  SMOKE_RUNS_ENV: string;
};

const load = async (): Promise<OutsideChecks> =>
  (await import(pathToFileURL(join(repoRoot, "scripts/board-e2e/outside-checks.mjs")).href)) as OutsideChecks;

// In order, on one worker: the stop test's Docker names are gone before the leftovers test looks.
test.describe.configure({ mode: "serial" });

/** The prefix of this spec's own Docker names. */
const OWN_RUN = "e2e-outside-checks";

const docker = (args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 60_000 });
const dockerAnswers = (): boolean => docker(["info", "--format", "{{.ServerVersion}}"]).status === 0;
const lines = (s: string | null | undefined) => String(s ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "");

/** The smoke's images, containers and volumes now (any run's), less this spec's own. */
function smokeLeftovers(except: string | null = OWN_RUN) {
  const mine = (n: string) => except !== null && n.includes(except);
  return {
    images: lines(docker(["images", "--format", "{{.Repository}}:{{.Tag}}", "aftermath-host"]).stdout).filter((i) => /:smoke-/.test(i) && !mine(i)),
    containers: lines(docker(["ps", "-a", "--filter", "name=aftermath-smoke-", "--format", "{{.Names}}"]).stdout).filter((n) => !mine(n)),
    volumes: lines(docker(["volume", "ls", "--filter", "name=aftermath-smoke-", "--format", "{{.Name}}"]).stdout).filter((n) => !mine(n)),
  };
}

test("outside-checks-the-reporting-cards-changes-get-their-checks", async () => {
  const m = await load();
  const ids = (paths: string[]) => m.outsideChecksFor(paths).map((p) => p.check.id);
  // Release identity: the bundle id in the Xcode project and the app's Info.plist.
  expect(ids(["apps/ios/Aftermath.xcodeproj/project.pbxproj", "apps/desktop/electron-builder.yml"])).toEqual(["ios-simulator-build"]);
  // The own-server CLI card: its CLI, its tests (they run in vp test, never a reason) and the smoke.
  const cli = m.outsideChecksFor(["packages/server/src/cli/main.ts", "packages/server/src/cli/main.test.ts", "infra/cloud-host/smoke.sh", "e2e/own-server-cli.spec.ts"]);
  expect(cli.map((p) => p.check.id)).toEqual(["cloud-host-smoke"]);
  expect(cli[0]?.because).toEqual(["infra/cloud-host/smoke.sh", "packages/server/src/cli/main.ts"]);
  // The release workflow card: its workflow gets actionlint (missing, and Docker refused, in its sandbox).
  expect(ids([".github/workflows/release-mac.yml"])).toEqual(["actionlint"]);
  // The smoke script takes the board's per-run names (parallel cards never share an image tag).
  const smoke = readFileSync(join(repoRoot, "infra/cloud-host/smoke.sh"), "utf8");
  expect(smoke).toContain('NAME="${SMOKE_NAME:-aftermath-smoke-$$}"');
  expect(smoke).toContain('VOLUME="${SMOKE_VOLUME:-aftermath-smoke-$$}"');
  expect(smoke).toContain('IMAGE="${IMAGE:-aftermath-host:smoke}"');
  // bubblewrap mounts its own /proc in the container: Docker's masked /proc paths must be off, or
  // every real-bwrap unit test fails with "Can't mount proc on /proc" (the board's smoke, 2026-12-15).
  const security = /^SECURITY="([^"]*)"$/m.exec(smoke)?.[1] ?? "";
  for (const opt of ["seccomp=unconfined", "apparmor=unconfined", "systempaths=unconfined"]) expect(security).toContain(`--security-opt ${opt}`);
  // A passing smoke means the real-bwrap unit tests passed and the server found bubblewrap usable:
  // the script stops on the first failure and checks the server's own log line.
  expect(smoke).toMatch(/^set -eu$/m);
  expect(smoke).toMatch(/vitest\.mjs && node "\$1" run src\/sandbox /);
  expect(smoke).toContain('grep -q "sandbox: bubblewrap ready" || { echo "bubblewrap is not usable in the container"; exit 1; }');
  // Each container run of the smoke uses those options.
  expect(smoke.match(/docker run (?:--rm |-d --name "\$NAME" )\$SECURITY/g)?.length ?? 0).toBe(4);
  const env = m.OUTSIDE_CHECKS.find((c) => c.id === "cloud-host-smoke")?.env?.("1-a");
  expect(env).toEqual(m.smokeNames("1-a"));
});

test("outside-checks-a-broken-ios-build-fails-unless-the-suite-runs-sandboxed", async () => {
  // Review: a broken compile printed beside CoreSimulator's "connection became invalid" (Xcode
  // prints it after an update, nothing sandboxed) was listed as "the sandbox blocked it" and never
  // counted, so the card passed with a broken iPhone build.
  const m = await load();
  const build = m.OUTSIDE_CHECKS.find((c) => c.id === "ios-simulator-build") as Check;
  expect(build).toBeDefined();
  const output = [
    "Aftermath/BoardView.swift:12:5: error: cannot find 'Foo' in scope",
    "CoreSimulatorService connection became invalid.  Simulator services will no longer be available.",
    "** BUILD FAILED **",
  ].join("\n");
  // The machine this suite runs on, probed for real: the board runs it outside the sandbox.
  const sandboxed = m.runsSandboxed();
  test.skip(sandboxed, "this suite runs in a seatbelt (the board runs it outside one)");
  const failed = m.outsideCheckResult(build, { exit: 65, output, sandboxed });
  expect(failed.status).toBe("failed");
  expect(failed.attempts[0]?.error?.message).toContain("cannot find 'Foo' in scope");
  expect(failed.attempts[0]?.error?.message).not.toContain(m.SANDBOX_BLOCKED_REASON);
  // A broken macro (plugin server) and a user outside the docker group fail too.
  expect(m.outsideCheckResult(build, { exit: 1, output: "swift-plugin-server produced malformed response", sandboxed }).status).toBe("failed");
  const smoke = m.OUTSIDE_CHECKS.find((c) => c.id === "cloud-host-smoke") as Check;
  expect(m.outsideCheckResult(smoke, { exit: 1, output: "permission denied while trying to connect to the Docker daemon socket", sandboxed }).status).toBe("failed");
  // The seatbelt's own refusal still says the sandbox blocked it, and is listed, not counted.
  const refused = m.outsideCheckResult(build, { exit: 74, output: "sandbox-exec: sandbox_apply: Operation not permitted", sandboxed });
  expect(refused.status).toBe("skipped");
  expect(refused.attempts[0]?.error?.message).toContain(m.SANDBOX_BLOCKED_REASON);
  // In a sandboxed suite the same CoreSimulator output proves nothing about the change.
  expect(m.outsideCheckResult(build, { exit: 65, output, sandboxed: true }).status).toBe("skipped");
});

test("outside-checks-the-board-names-its-checks-to-the-suite", async () => {
  // The iPhone build test below and the leftovers test read these names: the board sets them.
  const m = await load();
  expect(m.OUTSIDE_CHECKS_ENV).toBe("AFTERMATH_E2E_OUTSIDE_CHECKS");
  expect(m.SMOKE_RUNS_ENV).toBe("AFTERMATH_E2E_SMOKE_RUNS");
  const runner = readFileSync(join(repoRoot, "scripts/board-e2e.mjs"), "utf8");
  expect(runner).toContain("process.env[OUTSIDE_CHECKS_ENV] = outsideChecks.map(({ check }) => check.id).join(\",\")");
  // The checks' own time goes in the report, so the whole-suite history leaves it out.
  expect(runner).toContain("translated.doc.run.outsideChecksMs = outsideChecksMs");
  // A board run of this spec: the env lists only known check ids.
  const planned = (process.env.AFTERMATH_E2E_OUTSIDE_CHECKS ?? "").split(",").filter((id) => id !== "");
  const known = m.OUTSIDE_CHECKS.map((c) => c.id);
  for (const id of planned) expect(known).toContain(id);
});

test("outside-checks-a-stopped-smoke-leaves-no-container-volume-or-image", async () => {
  test.skip(!dockerAnswers(), "Docker does not answer here (no daemon, or the suite runs in a sandbox)");
  // Any local image stands in for the smoke's build: tagged with the run's name, never pulled.
  const base = lines(docker(["images", "-q"]).stdout)[0];
  test.skip(base === undefined, "no local Docker image to tag (the stand-in never pulls)");
  test.setTimeout(3 * 60_000);
  const m = await load();
  const real = m.OUTSIDE_CHECKS.find((c) => c.id === "cloud-host-smoke");
  expect(real).toBeDefined();
  const runId = `${OWN_RUN}-stop`;
  const names = m.smokeNames(runId);
  // As smoke.sh between its build and its stages: the image tagged, a container and a volume made,
  // then a foreground step that waits out TERM until the limit's SIGKILL.
  const script = [
    "set -eu",
    `docker tag ${base} "$IMAGE"`,
    `docker tag ${base} "$IMAGE-build"`,
    'docker volume create "$SMOKE_VOLUME" >/dev/null',
    // smoke.sh's CLI stage: its own `$VOLUME-cli`, removed only by a trap a SIGKILL never reaches.
    'docker volume create "$SMOKE_VOLUME-cli" >/dev/null',
    // Created, never started: `true` only so an image without a CMD is accepted.
    'docker create --name "$SMOKE_NAME" -v "$SMOKE_VOLUME:/data" "$IMAGE" true >/dev/null',
    'docker create "$IMAGE-build" true >/dev/null',
    "echo staged",
    "trap '' TERM",
    "sleep 600",
  ].join("\n");
  const check: Check = { ...(real as Check), limitMs: 20_000, command: () => ["sh", ["-c", script]] };
  const outcome = await m.runOutsideCheck(check, { root: repoRoot, available: () => true, runId, killGraceMs: 2_000, drainMs: 1_000 });
  expect(outcome.output).toContain("staged");
  expect(outcome.timedOut).toBe(true);
  const result = m.outsideCheckResult(check, outcome);
  expect(result.status).toBe("timed-out");

  const left = smokeLeftovers(null);
  expect(left.images.filter((i) => i.includes(runId)), "the run's image tags").toEqual([]);
  expect(left.containers.filter((n) => n.includes(runId)), "the run's container").toEqual([]);
  expect(left.volumes.filter((n) => n.includes(runId)), "the run's volumes (the CLI stage's -cli one too)").toEqual([]);
  expect(docker(["volume", "inspect", `${names.SMOKE_VOLUME}-cli`]).status, "the CLI stage's volume").not.toBe(0);
  expect(lines(docker(["ps", "-aq", "--filter", `ancestor=${names.IMAGE}-build`]).stdout), "the build image's containers").toEqual([]);
  // The base image itself is untouched: only the run's tags were removed.
  expect(docker(["image", "inspect", base]).status).toBe(0);
});

test("outside-checks-no-smoke-leftovers-after-the-board-check", async () => {
  // The board's run says which smoke runs it made (`AFTERMATH_E2E_SMOKE_RUNS`): only their names
  // count, never another card's smoke in flight or one a manual run left.
  const runs = (process.env.AFTERMATH_E2E_SMOKE_RUNS ?? "").split(",").filter((r) => r !== "");
  test.skip(runs.length === 0, "this run had no smoke check (its change did not call for one)");
  test.skip(!dockerAnswers(), "Docker does not answer here (no daemon, or the suite runs in a sandbox)");
  const all = smokeLeftovers(null);
  const ours = (n: string) => runs.some((r) => n.endsWith(`smoke-${r}`) || n.includes(`smoke-${r}-`));
  expect({
    images: all.images.filter(ours),
    containers: all.containers.filter(ours),
    volumes: all.volumes.filter(ours),
  }).toEqual({ images: [], containers: [], volumes: [] });
});

/** A bundle's `CFBundleIdentifier` (plutil, macOS). */
const bundleIdOf = (bundle: string): string =>
  spawnSync("plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(bundle, "Info.plist")], { encoding: "utf8" }).stdout.trim();

// Last: the longest, and in a serial spec a failure skips what follows.
test("outside-checks-the-iphone-app-builds-for-the-simulator-with-the-release-ids", async () => {
  // The release-identity card could not build the app in its sandbox (nested SwiftPM sandbox, the
  // macro plugin server, CoreSimulatorService). The board's check runs this same command outside it.
  const m = await load();
  const build = m.OUTSIDE_CHECKS.find((c) => c.id === "ios-simulator-build");
  expect(build).toBeDefined();
  const check = build as Check;
  // Review: only on a run whose change called for the iPhone check (the board names its checks in
  // `AFTERMATH_E2E_OUTSIDE_CHECKS`): elsewhere, a whole-suite run among them, it held a lane for up
  // to 20 min for nothing the change touched.
  const planned = (process.env.AFTERMATH_E2E_OUTSIDE_CHECKS ?? "").split(",");
  test.skip(!planned.includes(check.id), "this run's change did not call for the iPhone check (nothing under apps/ios changed)");
  needsMac("iosSimulatorBuild");
  test.skip(!m.toolAvailable(check.needs), "needs Xcode's iphonesimulator SDK");
  test.setTimeout(check.limitMs + 60_000);
  const scratch = mkdtempSync(join(tmpdir(), "e2e-outside-ios-"));
  try {
    // As the board does: the check's Swift packages first (AFT-623).
    expect(check.prepare?.({ root: repoRoot, scratch })?.error).toBeUndefined();
    const [command, args] = check.command(scratch);
    const r = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: check.limitMs });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    // The board would report this outcome as the check's result.
    const result = m.outsideCheckResult(check, { exit: r.error === undefined ? r.status : null, output, timedOut: r.error !== undefined });
    expect(result.status, output.slice(-6000)).toBe("passed");
    expect(output).toContain("** BUILD SUCCEEDED **");

    // The ids the release-identity card set line up in what was built.
    const products = join(scratch, "DerivedData/Build/Products/Debug-iphonesimulator");
    const app = readdirSync(products).find((f) => f.endsWith(".app"));
    expect(app, `an .app in ${products}`).toBeDefined();
    expect(bundleIdOf(join(products, app as string))).toBe("co.getaftermath.ios");
    expect(bundleIdOf(join(products, app as string, "PlugIns/NotificationService.appex"))).toBe("co.getaftermath.ios.NotificationService");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/**
 * No network for the build, as in the Test stage (AFT-587: "Could not resolve host: github.com"
 * cloning Phosphor's `core` submodule, exit 74): every git https/http/ssh URL is rewritten to a
 * host that does not resolve, and every proxy points at a closed port.
 */
const OFFLINE_ENV: Record<string, string> = {
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "url.https://offline.invalid/.insteadOf",
  GIT_CONFIG_VALUE_0: "https://",
  GIT_CONFIG_KEY_1: "url.https://offline.invalid/.insteadOf",
  GIT_CONFIG_VALUE_1: "http://",
  GIT_CONFIG_KEY_2: "url.https://offline.invalid/.insteadOf",
  GIT_CONFIG_VALUE_2: "git@github.com:",
  http_proxy: "http://127.0.0.1:9",
  https_proxy: "http://127.0.0.1:9",
  HTTP_PROXY: "http://127.0.0.1:9",
  HTTPS_PROXY: "http://127.0.0.1:9",
  ALL_PROXY: "http://127.0.0.1:9",
};

type SwiftpmCache = {
  ensureSwiftPackages: (opts: { root: string; cacheRoot?: string; run?: unknown }) => { dir?: string; error?: string; output?: string };
};

// AFT-623: the board's iPhone build check builds with the network denied, from the shared,
// pre-resolved Swift package cache (Phosphor and its `core` submodule included); a missing cache
// with no network is a harness error naming the package. Runs when the change calls for the
// iPhone check (apps/ios, or the cache module itself).
test("outside-checks-the-iphone-build-needs-no-network-with-the-shared-package-cache", async () => {
  const m = await load();
  const check = m.OUTSIDE_CHECKS.find((c) => c.id === "ios-simulator-build") as Check;
  const planned = (process.env.AFTERMATH_E2E_OUTSIDE_CHECKS ?? "").split(",");
  test.skip(!planned.includes(check.id), "this run's change did not call for the iPhone check");
  test.skip(process.platform !== "darwin" || !m.toolAvailable(check.needs), "needs macOS with Xcode's iphonesimulator SDK");
  test.setTimeout(check.limitMs + 5 * 60_000);
  const cache = (await import(pathToFileURL(join(repoRoot, "scripts/board-e2e/swiftpm-cache.mjs")).href)) as SwiftpmCache;

  // The shared cache is there (the board's run filled it before its checks), submodules included.
  const shared = cache.ensureSwiftPackages({ root: repoRoot });
  expect(shared.error, shared.output?.slice(-4000)).toBeUndefined();
  const core = join(shared.dir as string, "checkouts/swift/core");
  expect(readdirSync(core).length, `Phosphor's core submodule in ${core}`).toBeGreaterThan(0);

  // The check's own build, offline: it fetches nothing.
  const scratch = mkdtempSync(join(tmpdir(), "e2e-outside-ios-offline-"));
  try {
    expect(check.prepare?.({ root: repoRoot, scratch })?.error).toBeUndefined();
    const [command, args] = check.command(scratch);
    const r = spawnSync(command, args, {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      timeout: check.limitMs,
      env: { ...process.env, ...OFFLINE_ENV },
    });
    const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const result = m.outsideCheckResult(check, { exit: r.error === undefined ? r.status : null, output, timedOut: r.error !== undefined });
    test.info().attach("xcodebuild-offline.log", { body: output.slice(-200_000), contentType: "text/plain" });
    expect(result.status, output.slice(-6000)).toBe("passed");
    expect(output).toContain("** BUILD SUCCEEDED **");
    expect(output).not.toMatch(/Could not resolve host/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  // No cache and no network: the fill fails, and says so as a harness error naming the package.
  const empty = mkdtempSync(join(tmpdir(), "e2e-swiftpm-empty-"));
  try {
    const offlineRun = (c: string, a: string[], o: Record<string, unknown>) =>
      spawnSync(c, a, { ...o, env: { ...process.env, ...OFFLINE_ENV, ...((o.env as object | undefined) ?? {}) } });
    const missing = cache.ensureSwiftPackages({ root: repoRoot, cacheRoot: empty, run: offlineRun });
    expect(missing.dir).toBeUndefined();
    expect(missing.error).toMatch(/not in the shared cache and could not be fetched/);
    expect(missing.error).toContain("https://github.com/phosphor-icons/swift 2.1.0");
    expect(readdirSync(empty).flatMap((k) => readdirSync(join(empty, k)))).not.toContain("SourcePackages");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
