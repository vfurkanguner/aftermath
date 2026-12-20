// node --test scripts/checks.test.mjs: Aftermath's own checks state their platform (AFT-631).
import assert from "node:assert/strict";
import { test } from "node:test";
import { LINUX, MAC } from "../e2e/helpers/platforms.mjs";
import { OUTSIDE_CHECKS, runOutsideCheck, wrongOsReason } from "./board-e2e/outside-checks.mjs";
import { unrunnableReason } from "./board-e2e/select.mjs";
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
  assert.deepEqual(ids(linux.elsewhere), ["aftermathkit-swift-test", "device-helper-build", "ios-simulator-build", "package", "signing-tests"]);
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
  assert.deepEqual(r, { skipped: "needs macOS; not run on this Linux machine" });
  assert.equal(probed, false);
});

test("the board's selection never runs a Mac-only spec on Linux", () => {
  const ok = { captureBrowserInstalled: true };
  assert.equal(unrunnableReason("phase-13-board-e2e.spec.ts", "", { ...ok, os: MAC }), null);
  assert.match(unrunnableReason("phase-13-board-e2e.spec.ts", "", { ...ok, os: LINUX }), /^needs macOS: launches the Electron app/);
  assert.equal(unrunnableReason("own-server-cli.spec.ts", "", { ...ok, os: LINUX }), null);
});
