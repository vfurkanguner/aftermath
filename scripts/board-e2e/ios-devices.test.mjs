// node --test scripts/board-e2e/ios-devices.test.mjs
//
// iPhone M6's simulator rig (`e2e/helpers/ios-devices.mjs`) — what it leaves in the temp dir and
// which build it tests. Up to 3 e2e runs go at once across card worktrees, so one checkout's
// DerivedData is never another's; the `.xctestrun` tested is the build's newest, not a name sort's
// last; and a worker's logs (tens of MB) go once that worker is gone, never while it runs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { iosDerivedDataDir, iosLogsDir, newestXctestrun, staleIosLogDirs, sweepStaleIosLogs } from "../../e2e/helpers/ios-devices.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("each checkout builds into its own DerivedData, the same one every run", () => {
  const a = iosDerivedDataDir("/repo/.aftermath/worktrees/card-a", "/tmp/x");
  const b = iosDerivedDataDir("/repo/.aftermath/worktrees/card-b", "/tmp/x");
  assert.notEqual(a, b);
  assert.equal(a, iosDerivedDataDir("/repo/.aftermath/worktrees/card-a", "/tmp/x"));
  assert.match(a, /^\/tmp\/x\/aftermath-e2e-ios-derived-[0-9a-f]{12}$/);
  assert.ok(iosDerivedDataDir(root).startsWith(tmpdir()));
});

test("the newest .xctestrun is tested, not the one a name sort puts last", () => {
  const files = [
    { name: "Aftermath_iphonesimulator26.2-arm64.xctestrun", mtimeMs: 1_000 },
    { name: "Aftermath_iphonesimulator26.10-arm64.xctestrun", mtimeMs: 2_000 },
    { name: "Aftermath_iphoneos26.10-arm64.xctestrun", mtimeMs: 3_000 },
    { name: "Other_iphonesimulator26.10-arm64.xctestrun", mtimeMs: 4_000 },
    { name: "Debug-iphonesimulator", mtimeMs: 5_000 },
  ];
  assert.equal(newestXctestrun(files, "Aftermath"), "Aftermath_iphonesimulator26.10-arm64.xctestrun");
  assert.equal(newestXctestrun([], "Aftermath"), undefined);
});

test("a worker's logs go once it is gone, never while it runs, and nothing else is touched", () => {
  assert.equal(iosLogsDir(4242, "/tmp/x"), "/tmp/x/aftermath-e2e-ios-logs-4242");
  assert.throws(() => iosLogsDir(0, "/tmp/x"));
  const names = ["aftermath-e2e-ios-logs-11", "aftermath-e2e-ios-logs-22", "aftermath-e2e-ios-logs-0", "aftermath-e2e-ios-logs-x", "aftermath-e2e-ios-derived-abc", "other"];
  assert.deepEqual(
    staleIosLogDirs(names, (pid) => pid === 22),
    ["aftermath-e2e-ios-logs-11"],
  );

  const dir = mkdtempSync(join(tmpdir(), "ios-logs-sweep-"));
  try {
    const mine = iosLogsDir(process.pid, dir);
    // A pid that is surely gone: past the kernel's pid range.
    const gone = iosLogsDir(99_999_999, dir);
    const other = join(dir, "aftermath-e2e-ios-derived-0123456789ab");
    for (const d of [mine, gone, other]) {
      mkdirSync(d);
      writeFileSync(join(d, "build.log"), "x");
    }
    assert.equal(sweepStaleIosLogs(dir), 1);
    assert.equal(existsSync(gone), false);
    assert.equal(existsSync(mine), true);
    assert.equal(existsSync(other), true);
    assert.equal(sweepStaleIosLogs(join(dir, "missing")), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
