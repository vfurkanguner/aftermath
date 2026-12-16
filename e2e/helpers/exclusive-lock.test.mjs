import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireSync, LockTimeout, tryAcquire } from "./exclusive-lock.mjs";

// Harness 2026-12-16: a run waiting for the device lock (another card's device lane) said one line
// and then nothing, with no CPU use, until the board's hang watch (10 min) stopped it as a hung
// runner. A wait must keep saying it is still waiting.
test("a long wait for a held lock keeps reporting it is still waiting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-lock-test-"));
  // A live holder that is not this process.
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  t.after(() => {
    holder.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve) => holder.once("spawn", resolve));
  assert.equal(tryAcquire("device", { dir, pid: holder.pid, startOf: () => null }), true);

  const waits = [];
  const still = [];
  assert.throws(
    () =>
      acquireSync("device", {
        dir,
        pollMs: 10,
        heartbeatMs: 100,
        timeoutMs: 550,
        onWait: (owner) => waits.push(owner?.pid),
        onStillWaiting: (owner, waitedMs) => still.push({ pid: owner?.pid, waitedMs }),
      }),
    LockTimeout,
  );
  assert.deepEqual(waits, [holder.pid]);
  assert.ok(still.length >= 3, `still-waiting reports: ${still.length}`);
  assert.ok(still.every((s) => s.pid === holder.pid));
  // Spaced by the heartbeat, and growing.
  for (let i = 1; i < still.length; i++) assert.ok(still[i].waitedMs - still[i - 1].waitedMs >= 100);
});

test("a lock that is free is taken with no waiting report", () => {
  const dir = mkdtempSync(join(tmpdir(), "aftermath-lock-test-"));
  try {
    let reports = 0;
    const waited = acquireSync("device", { dir, heartbeatMs: 1, onWait: () => reports++, onStillWaiting: () => reports++ });
    assert.equal(reports, 0);
    assert.ok(waited < 1000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
