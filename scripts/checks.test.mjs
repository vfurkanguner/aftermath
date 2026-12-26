// node --test scripts/checks.test.mjs: Aftermath's own checks state their platform (AFT-631).
import assert from "node:assert/strict";
import { test } from "node:test";
import { LINUX, MAC } from "../e2e/helpers/platforms.mjs";
import { OUTSIDE_CHECKS, runOutsideCheck, wrongOsReason } from "./board-e2e/outside-checks.mjs";
import { selectSpecs, unrunnableReason, wrongOsResult } from "./board-e2e/select.mjs";
import { CHECKS, checksFor } from "./checks.mjs";

const ids = (list) => list.map((c) => c.id).sort();
const outside = (id) => OUTSIDE_CHECKS.find((c) => c.id === id);

test("every check and outside check states the OSes it runs on", () => {
  for (const c of [...CHECKS, ...OUTSIDE_CHECKS]) {
    assert.ok(Array.isArray(c.os) && c.os.length > 0, c.id);
    for (const os of c.os) assert.ok([MAC, LINUX].includes(os), `${c.id}: ${os}`);
  }
});

test("a Linux runner takes tsc, lint, unit tests, script tests, the smoke and actionlint; Macs keep the rest", () => {
  const linux = checksFor(LINUX);
  assert.deepEqual(ids(linux.run), ["actionlint", "cloud-host-smoke", "lint", "script-tests", "typecheck", "unit-tests"]);
  assert.deepEqual(ids(linux.elsewhere), [
    "aftermathkit-swift-test",
    "device-helper-build",
    "device-helper-swift-build",
    "ios-simulator-build",
    "package",
    "signing-tests",
  ]);
  const mac = checksFor(MAC);
  assert.deepEqual(mac.elsewhere, []);
  assert.equal(mac.run.length, CHECKS.length + OUTSIDE_CHECKS.length);
});

test("an Xcode outside check is never run on Linux: it is listed as not run, with why", async () => {
  const ios = outside("ios-simulator-build");
  assert.equal(wrongOsReason(ios, MAC), null);
  assert.equal(wrongOsReason(ios, LINUX), "needs macOS; not run on this Linux machine");
  assert.equal(wrongOsReason(outside("cloud-host-smoke"), LINUX), null);
  let probed = false;
  const r = await runOutsideCheck(ios, {
    root: ".",
    platform: LINUX,
    available: () => {
      probed = true;
      return true;
    },
  });
  assert.deepEqual(r, { skipped: "needs macOS; not run on this Linux machine", wrongOs: true });
  assert.equal(probed, false);
});

const SPECS = [
  { name: "phase-1.spec.ts", source: `test("boots", () => {});` },
  { name: "phase-6.spec.ts", source: `test("host", () => { getByTestId("toast-host"); });` },
  { name: "e2e-artifacts-untracked.spec.ts", source: `test("ignored", () => {});` },
];
const appChange = { path: "apps/web/src/shell/toast-host.tsx", source: `export const X = () => <div data-testid="toast-host" />;`, patch: null };

test("an all-Mac selection on Linux smokes with a Linux spec, never the Electron smoke set", () => {
  const linux = selectSpecs({ changed: [appChange], specs: SPECS, captureBrowserInstalled: true, os: LINUX });
  assert.deepEqual(linux.run.map((r) => r.name), ["e2e-artifacts-untracked.spec.ts"]);
  assert.deepEqual(linux.skipped.map((s) => [s.name, s.wrongOs]), [["phase-6.spec.ts", true]]);
  // On macOS nothing changes: the app's spec runs.
  const mac = selectSpecs({ changed: [appChange], specs: SPECS, captureBrowserInstalled: true, os: MAC });
  assert.deepEqual(mac.run.map((r) => r.name), ["phase-6.spec.ts"]);
  assert.deepEqual(mac.skipped, []);
});

test("a Linux run that skipped Mac work fails, naming it; nothing skipped for its OS adds nothing", () => {
  const linux = selectSpecs({ changed: [appChange], specs: SPECS, captureBrowserInstalled: true, os: LINUX });
  const r = wrongOsResult(linux, [outside("ios-simulator-build")], LINUX);
  assert.equal(r.status, "failed");
  assert.match(r.attempts[0].error.message, /cannot pass: run the Test column on a macOS machine/);
  assert.match(r.attempts[0].error.message, /- phase-6\.spec\.ts: needs macOS: launches the Electron app/);
  assert.match(r.attempts[0].error.message, /- iPhone app builds for the simulator \(xcodebuild\): needs macOS/);
  const mac = selectSpecs({ changed: [appChange], specs: SPECS, captureBrowserInstalled: true, os: MAC });
  assert.equal(wrongOsResult(mac, [], MAC), null);
});

test("the board's selection never runs a Mac-only spec on Linux", () => {
  const ok = { captureBrowserInstalled: true };
  assert.equal(unrunnableReason("phase-13-board-e2e.spec.ts", "", { ...ok, os: MAC }), null);
  assert.match(unrunnableReason("phase-13-board-e2e.spec.ts", "", { ...ok, os: LINUX }), /^needs macOS: launches the Electron app/);
  assert.equal(unrunnableReason("own-server-cli.spec.ts", "", { ...ok, os: LINUX }), null);
});
