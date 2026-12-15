// node --test scripts/board-e2e/
// Harness 2026-12-15: card agents reported that their sandbox blocked the iPhone app's simulator
// build and the cloud host's Docker smoke, and the Test stage (and board_run_e2e) never ran them
// either: an apps/ios or infra/cloud-host change selected nothing but the smoke set.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MISSING,
  NEEDS,
  OUTSIDE_CHECKS,
  SANDBOX_BLOCKED_REASON,
  outsideCheckResult,
  outsideChecksFor,
  outsideChecksReserveMs,
  runOutsideCheck,
  toolAvailable,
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
  assert.deepEqual(buildArgs.slice(-2), ["-derivedDataPath", "/s/DerivedData"]);
  assert.deepEqual(byId("aftermathkit-swift-test").command("/s"), ["swift", ["test", "--package-path", "apps/ios/AftermathKit", "--scratch-path", "/s/build"]]);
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
  assert.equal(noDocker.selected, false);

  const sandboxed = outsideCheckResult(byId("ios-simulator-build"), {
    exit: 74,
    output: "error: sandbox-exec: sandbox_apply: Operation not permitted\n",
  });
  assert.equal(sandboxed.status, "skipped");
  assert.ok(sandboxed.attempts[0].error.message.includes(SANDBOX_BLOCKED_REASON));

  const passed = outsideCheckResult(smoke, { exit: 0, output: "ok" });
  const { doc } = toReportDocument([], { checks: [failed, noDocker, sandboxed, passed] });
  assert.deepEqual(doc.run.summary, { selected: 2, passed: 1, failed: 1, flaky: 0 });
  assert.equal(doc.run.results.length, 4);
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

  const missing = await runOutsideCheck(check(["/nonexistent/tool-for-board-e2e", []]), { root: process.cwd(), available: () => true });
  assert.equal(missing.exit, null);
  assert.match(missing.output, /ENOENT/);
});
