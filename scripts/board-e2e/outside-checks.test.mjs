// node --test scripts/board-e2e/
// Harness 2026-12-15: card agents reported that their sandbox blocked the iPhone app's simulator
// build and the cloud host's Docker smoke, and the Test stage (and board_run_e2e) never ran them
// either: an apps/ios or infra/cloud-host change selected nothing but the smoke set.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  MISSING,
  NEEDS,
  OUTSIDE_CHECKS,
  SANDBOX_BLOCKED_REASON,
  outsideCheckResult,
  outsideChecksFor,
  outsideChecksReserveMs,
  notRunNote,
  runOutsideCheck,
  runsSandboxed,
  smokeNames,
  toolAvailable,
  ACTIONLINT_IMAGE,
} from "./outside-checks.mjs";
import { toReportDocument } from "./report.mjs";

const ids = (planned) => planned.map((p) => p.check.id);
const byId = (id) => OUTSIDE_CHECKS.find((c) => c.id === id);

test("what the card sandbox blocks gets its check in the Test stage: the iPhone build, AftermathKit's tests, the Docker smoke", () => {
  // The release-identity card: the bundle id in the Xcode project.
  assert.deepEqual(ids(outsideChecksFor(["apps/ios/Aftermath.xcodeproj/project.pbxproj"])), ["ios-simulator-build"]);
  // An AftermathKit source: the app build and the package's own tests.
  const kit = outsideChecksFor(["apps/ios/AftermathKit/Sources/AftermathKit/Noise.swift"]);
  assert.deepEqual(ids(kit), ["ios-simulator-build", "aftermathkit-swift-test"]);
  assert.deepEqual(kit[1].because, ["apps/ios/AftermathKit/Sources/AftermathKit/Noise.swift"]);
  // The native Swift device-helper / computer-use bundle: blocked by merge sandbox ESCAPE_RULES, built here.
  const helper = outsideChecksFor(["apps/device-helper/Sources/DeviceHelper/Protocol.swift"]);
  assert.deepEqual(ids(helper), ["device-helper-swift-build"]);
  assert.deepEqual(helper[0].because, ["apps/device-helper/Sources/DeviceHelper/Protocol.swift"]);
  // The own-server CLI card: its CLI and the image's smoke script.
  const cli = outsideChecksFor(["packages/server/src/cli/main.ts", "infra/cloud-host/smoke.sh", "README.md"]);
  assert.deepEqual(ids(cli), ["cloud-host-smoke"]);
  assert.deepEqual(cli[0].because, ["infra/cloud-host/smoke.sh", "packages/server/src/cli/main.ts"]);
  assert.deepEqual(ids(outsideChecksFor(["packages/server/src/headless/boot.ts", "packages/server/src/sandbox/suite-sandbox.ts"])), ["cloud-host-smoke"]);
});

test("nothing else calls for them: web, docs, other server code, TypeScript unit tests", () => {
  assert.deepEqual(
    outsideChecksFor([
      "apps/web/src/board/card.tsx",
      "docs/superpowers/specs/2026-12-07-iphone-app-design.md",
      "packages/server/src/kanban/engine.ts",
      "packages/server/src/cli/main.test.ts",
      "packages/server/src/sandbox/suite-sandbox.test.ts",
      "e2e/ios/iphone-sim.spec.ts",
    ]),
    [],
  );
});

test("the board reserves each planned check's time limit", () => {
  const planned = outsideChecksFor(["apps/ios/AftermathKit/Package.swift", "infra/cloud-host/Dockerfile"]);
  assert.equal(outsideChecksReserveMs(planned), byId("ios-simulator-build").limitMs + byId("aftermathkit-swift-test").limitMs + byId("cloud-host-smoke").limitMs);
  assert.equal(outsideChecksReserveMs([]), 0);
});

test("the checks run the commands the agents could not", () => {
  const [build, buildArgs] = byId("ios-simulator-build").command("/s");
  assert.equal(build, "xcodebuild");
  assert.ok(buildArgs.includes("iphonesimulator") && buildArgs.includes("apps/ios/Aftermath.xcodeproj"));
  // AFT-623: from the copy of the shared Swift package cache, never fetched.
  assert.deepEqual(buildArgs.slice(buildArgs.indexOf("-derivedDataPath"), buildArgs.indexOf("-derivedDataPath") + 2), ["-derivedDataPath", "/s/DerivedData"]);
  assert.deepEqual(buildArgs.slice(-5), [
    "-clonedSourcePackagesDirPath",
    "/s/SourcePackages",
    "-disableAutomaticPackageResolution",
    "-onlyUsePackageVersionsFromResolvedFile",
    "-skipPackageUpdates",
  ]);
  assert.deepEqual(byId("aftermathkit-swift-test").command("/s"), ["swift", ["test", "--package-path", "apps/ios/AftermathKit", "--scratch-path", "/s/build"]]);
  assert.deepEqual(byId("device-helper-swift-build").command("/s"), [
    "swift",
    [
      "build",
      "-c",
      "release",
      "--arch",
      "arm64",
      "--package-path",
      "apps/device-helper",
      "--scratch-path",
      "/s/build",
      "--disable-automatic-resolution",
      "--only-use-versions-from-resolved-file",
    ],
  ]);
  assert.equal(typeof byId("device-helper-swift-build").prepare, "function");
  assert.deepEqual(byId("cloud-host-smoke").command("/s"), ["sh", ["infra/cloud-host/smoke.sh"]]);
});

test("a check's outcome is one result: a failure fails the card, a missing tool or the suite's sandbox is listed and not counted", () => {
  const smoke = byId("cloud-host-smoke");
  const failed = outsideCheckResult(smoke, { exit: 1, output: "== build\nERROR: failed to solve\n" });
  assert.equal(failed.status, "failed");
  assert.match(failed.attempts[0].error.message, /^sh exited 1[\s\S]*failed to solve/);

  const timedOut = outsideCheckResult(smoke, { exit: null, output: "== build", timedOut: true });
  assert.equal(timedOut.status, "timed-out");
  assert.match(timedOut.attempts[0].error.message, /ran out of its 30 min/);

  const noDocker = outsideCheckResult(smoke, { skipped: MISSING[NEEDS.docker] });
  assert.equal(noDocker.status, "skipped");
  // Review: listed in the Tests tab (the board drops `selected: false` results), and noted.
  assert.notEqual(noDocker.selected, false);
  assert.match(notRunNote(noDocker), /^Check cloud host smoke in Docker \(infra\/cloud-host\/smoke\.sh\) not run: Docker is not reachable .*unchecked\.$/);

  const sandboxed = outsideCheckResult(byId("ios-simulator-build"), {
    exit: 74,
    output: "error: sandbox-exec: sandbox_apply: Operation not permitted\n",
  });
  assert.equal(sandboxed.status, "skipped");
  assert.ok(sandboxed.attempts[0].error.message.includes(SANDBOX_BLOCKED_REASON));
  assert.notEqual(sandboxed.selected, false);
  assert.ok(notRunNote(sandboxed).includes(SANDBOX_BLOCKED_REASON));

  const passed = outsideCheckResult(smoke, { exit: 0, output: "ok" });
  assert.equal(notRunNote(passed), null);
  assert.equal(notRunNote(failed), null);
  const { doc } = toReportDocument([], { checks: [failed, noDocker, sandboxed, passed] });
  assert.deepEqual(doc.run.summary, { selected: 2, passed: 1, failed: 1, flaky: 0 });
  assert.equal(doc.run.results.length, 4);
});

test("review: a CoreSimulator or plugin-server line means the sandbox only when the suite runs in one; a real build failure stays failed", () => {
  const build = byId("ios-simulator-build");
  const output =
    "Aftermath/BoardView.swift:12:5: error: cannot find 'Foo' in scope\nCoreSimulatorService connection became invalid.\n** BUILD FAILED **\n";
  // Nothing sandboxed (after an Xcode update CoreSimulator prints this anyway): the compile error counts.
  const unsandboxed = outsideCheckResult(build, { exit: 65, output });
  assert.equal(unsandboxed.status, "failed");
  assert.match(unsandboxed.attempts[0].error.message, /cannot find 'Foo'/);
  assert.equal(outsideCheckResult(build, { exit: 1, output: "swift-plugin-server produced malformed response\n" }).status, "failed");
  assert.equal(
    outsideCheckResult(byId("cloud-host-smoke"), { exit: 1, output: "permission denied while trying to connect to the Docker daemon socket\n" }).status,
    "failed",
  );
  // The suite runs sandboxed: the same output proves nothing about the change.
  assert.equal(outsideCheckResult(build, { exit: 65, output, sandboxed: true }).status, "skipped");
  // The seatbelt's own refusal says it on its own.
  assert.equal(outsideCheckResult(build, { exit: 74, output: "sandbox_apply: Operation not permitted\n", sandboxed: false }).status, "skipped");
  // A pass is a pass, sandboxed or not.
  assert.equal(outsideCheckResult(build, { exit: 0, output, sandboxed: true }).status, "passed");
});

test("runsSandboxed: sandbox-exec refused with sandbox_apply inside a seatbelt; never off macOS", () => {
  const asked = [];
  const refused = (c, a) => (asked.push([c, ...a]), { status: 71, stdout: "", stderr: "sandbox-exec: sandbox_apply: Operation not permitted\n" });
  assert.equal(runsSandboxed({ platform: "darwin", run: refused }), true);
  assert.deepEqual(asked, [["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]]);
  assert.equal(runsSandboxed({ platform: "darwin", run: () => ({ status: 0, stdout: "", stderr: "" }) }), false);
  // Another failure (no sandbox-exec at all) is no sign of a seatbelt.
  assert.equal(runsSandboxed({ platform: "darwin", run: () => ({ status: null, error: new Error("ENOENT"), stdout: "", stderr: "" }) }), false);
  assert.equal(runsSandboxed({ platform: "linux", run: refused }), false);
  // This very test, run in a card's seatbelt, is sandboxed; outside one it is not: both are fine.
  if (process.platform === "darwin") assert.equal(typeof runsSandboxed(), "boolean");
});

test("tool probes: Xcode only on macOS with the simulator SDK, Docker when its daemon answers", () => {
  const ok = () => true;
  const no = () => false;
  assert.equal(toolAvailable(NEEDS.xcode, { platform: "linux", probe: ok }), false);
  assert.equal(toolAvailable(NEEDS.xcode, { platform: "darwin", probe: ok }), true);
  assert.equal(toolAvailable(NEEDS.xcode, { platform: "darwin", probe: no }), false);
  const asked = [];
  toolAvailable(NEEDS.docker, { probe: (c, a) => (asked.push([c, ...a]), true) });
  assert.deepEqual(asked, [["docker", "info", "--format", "{{.ServerVersion}}"]]);
});

test("a workflow change gets actionlint: a local one, else its pinned image in Docker", () => {
  // The release workflow card: actionlint missing and Docker refused in its sandbox.
  assert.deepEqual(ids(outsideChecksFor([".github/workflows/release-mac.yml"])), ["actionlint"]);
  assert.deepEqual(ids(outsideChecksFor([".github/workflows/deploy.yaml"])), ["actionlint"]);
  assert.deepEqual(ids(outsideChecksFor([".github/dependabot.yml", ".github/workflows/README.md"])), []);
  const [sh, [flag, script]] = byId("actionlint").command("/s");
  assert.equal(sh, "sh");
  assert.equal(flag, "-c");
  assert.match(script, /^if command -v actionlint .*then exec actionlint; else exec docker run --rm -v "\$PWD:\/repo" -w \/repo rhysd\/actionlint:\d+\.\d+\.\d+; fi$/);
  assert.equal(script.includes(ACTIONLINT_IMAGE), true);
  // Either tool will do; neither: not run, with the reason.
  const probes = (have) => (c) => have.includes(c);
  assert.equal(toolAvailable(NEEDS.actionlint, { probe: probes(["actionlint"]) }), true);
  assert.equal(toolAvailable(NEEDS.actionlint, { probe: probes(["docker"]) }), true);
  assert.equal(toolAvailable(NEEDS.actionlint, { probe: probes([]) }), false);
  assert.match(MISSING[NEEDS.actionlint], /neither actionlint nor Docker/);
});

test("running a check: a missing tool never starts it; its exit and output come back; the time limit stops it", async () => {
  const check = (command, limitMs = 60_000) => ({ ...byId("cloud-host-smoke"), limitMs, command: () => command });
  assert.deepEqual(await runOutsideCheck(check(["false", []]), { root: process.cwd(), available: () => false }), { skipped: MISSING[NEEDS.docker] });

  const ran = await runOutsideCheck(check([process.execPath, ["-e", "console.log('built'); process.exit(3)"]]), { root: process.cwd(), available: () => true });
  assert.equal(ran.exit, 3);
  assert.equal(ran.timedOut, false);
  assert.match(ran.output, /built/);

  const slow = await runOutsideCheck(check([process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]], 200), { root: process.cwd(), available: () => true });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exit, null);

  const missingTool = await runOutsideCheck(check(["/nonexistent/tool-for-board-e2e", []]), { root: process.cwd(), available: () => true });
  assert.equal(missingTool.exit, null);
  assert.match(missingTool.output, /ENOENT/);
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Whether this process may read the process table (a card's sandbox refuses `ps` and `pgrep`). */
const processTableReadable = () => {
  const ps = spawnSync("ps", ["-A", "-o", "pid="], { encoding: "utf8" });
  if (ps.status === 0 && ps.stdout.trim() !== "") return true;
  return spawnSync("pgrep", ["-P", "1"], { encoding: "utf8" }).status !== 3;
};

test("the time limit stops the whole tree: a parent that waits out TERM and a grandchild that ignores it, holding the pipes", async (t) => {
  // As smoke.sh under its TERM trap, with `docker build` in the foreground: the parent ignores TERM
  // and waits; its child ignores TERM and keeps stdout and stderr open.
  const grandchild = "process.on('SIGTERM', () => {}); console.log('grandchild ' + process.pid); setInterval(() => {}, 1000)";
  const parent = `process.on('SIGTERM', () => {}); require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' }); setInterval(() => {}, 1000)`;
  const check = { ...byId("cloud-host-smoke"), limitMs: 500, command: () => [process.execPath, ["-e", parent]], env: undefined, cleanup: undefined };
  const started = Date.now();
  const r = await runOutsideCheck(check, { root: process.cwd(), available: () => true, killGraceMs: 300, drainMs: 300 });
  assert.equal(r.timedOut, true);
  assert.equal(r.exit, null);
  assert.ok(Date.now() - started < 10_000, "the check ended soon after its limit");
  const pid = Number(/grandchild (\d+)/.exec(r.output)?.[1]);
  assert.ok(Number.isInteger(pid) && pid > 0, r.output);
  // SIGKILL lands asynchronously.
  if (!processTableReadable()) {
    // A card's sandbox refuses `ps` and `pgrep`, so the tree cannot be walked here (the Test stage
    // runs outside it). The check still ended; the grandchild is stopped by hand.
    process.kill(pid, "SIGKILL");
    t.diagnostic("grandchild-killed assertion skipped: ps and pgrep cannot read the process table here");
    return;
  }
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(alive(pid), false, "the grandchild was killed");
});

test("the Docker smoke builds its own image tag per run, and removes its containers, volume and images after", async () => {
  const smoke = byId("cloud-host-smoke");
  const env = smoke.env("123-abc");
  assert.deepEqual(env, smokeNames("123-abc"));
  assert.equal(env.IMAGE, "aftermath-host:smoke-123-abc");
  assert.notEqual(smoke.env("456-def").IMAGE, env.IMAGE);

  // The check's process gets the env; the cleanup runs with the same names, after it.
  const steps = [];
  const check = { ...smoke, command: () => [process.execPath, ["-e", "console.log('image=' + process.env.IMAGE + ' name=' + process.env.SMOKE_NAME)"]] };
  const r = await runOutsideCheck(check, { root: process.cwd(), available: () => true, runId: "123-abc", cleanupRun: (step) => steps.push(step) });
  assert.equal(r.exit, 0);
  assert.match(r.output, /image=aftermath-host:smoke-123-abc name=aftermath-smoke-123-abc/);
  const flat = steps.map(([c, a]) => [c, ...a].join(" "));
  assert.ok(flat[0].includes("--filter ancestor=aftermath-host:smoke-123-abc --filter ancestor=aftermath-host:smoke-123-abc-build"), flat[0]);
  assert.deepEqual(flat.slice(1), [
    "docker rm -f aftermath-smoke-123-abc",
    "docker volume rm -f aftermath-smoke-123-abc aftermath-smoke-123-abc-cli",
    "docker image rm -f aftermath-host:smoke-123-abc aftermath-host:smoke-123-abc-build",
  ]);
});

test("AFT-623: the iPhone build gets its Swift packages before it runs; a change to how is checked by the build", () => {
  assert.equal(typeof byId("ios-simulator-build").prepare, "function");
  assert.deepEqual(ids(outsideChecksFor(["scripts/board-e2e/swiftpm-cache.mjs"])), ["ios-simulator-build"]);
  assert.deepEqual(ids(outsideChecksFor(["scripts/board-e2e/swiftpm-cache.test.mjs"])), []);
});

test("AFT-623: packages the harness could not provide are a harness error, never the card's failure; nothing runs", async () => {
  const ran = [];
  const check = {
    ...byId("ios-simulator-build"),
    prepare: () => ({ error: "the iPhone app's Swift packages are not in the shared cache and could not be fetched (no network here?): https://github.com/phosphor-icons/swift 2.1.0", output: "Could not resolve host: github.com" }),
    command: () => (ran.push(1), [process.execPath, ["-e", ""]]),
  };
  const r = await runOutsideCheck(check, { root: process.cwd(), available: () => true });
  assert.deepEqual(Object.keys(r), ["harnessError"]);
  assert.match(r.harnessError, /^iPhone app builds for the simulator \(xcodebuild\): the iPhone app's Swift packages are not in the shared cache.*phosphor-icons\/swift 2\.1\.0/);
  assert.equal(ran.length, 0);
  // The suite's own seatbelt refused the fill: not run, as any sandbox refusal.
  const sandboxed = await runOutsideCheck({ ...check, prepare: () => ({ error: "x", output: "sandbox-exec: sandbox_apply: Operation not permitted" }) }, { root: process.cwd(), available: () => true });
  assert.deepEqual(sandboxed, { skipped: SANDBOX_BLOCKED_REASON });
  // A prepare that throws (a copy refused) is the harness's error too, not a crash of the run.
  const thrown = await runOutsideCheck({ ...check, prepare: () => { throw new Error("EACCES: permission denied, open '.git/config'"); } }, { root: process.cwd(), available: () => true });
  assert.match(thrown.harnessError, /could not prepare it: EACCES/);
  // Prepared: the check runs.
  const ok = await runOutsideCheck({ ...check, prepare: () => ({ dir: "/x" }) }, { root: process.cwd(), available: () => true });
  assert.equal(ok.exit, 0);
});
