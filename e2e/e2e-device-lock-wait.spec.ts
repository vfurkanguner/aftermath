import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * 2026-12-16 (Harness: Test run — the test runner hung, no output, no CPU use): e2e/run.mjs waited
 * for the `device` lock (another card's device lane) with one line and then nothing, blocked with
 * no CPU use, and the board's no-progress watch (10 min) stopped the run as hung, twice (AFT-546).
 * The wait now writes a line every minute (`acquireSync`'s `onStillWaiting`, run.mjs's device
 * lane). This checks that a blocked wait's lines reach the board through a pipe while it waits, as
 * the board reads a suite runner's output, and that the wait still takes the lock once it frees.
 *
 * No app: the run's own lock wait is the change. Every lock here lives in a temp dir, never the
 * machine's real device lock.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK = pathToFileURL(join(ROOT, "e2e/helpers/exclusive-lock.mjs")).href;

interface ExclusiveLock {
  tryAcquire(name: string, opts: { dir: string; pid: number; startOf?: (pid: number) => number | null }): boolean;
}
const loadLock = async (): Promise<ExclusiveLock> => (await import(LOCK)) as ExclusiveLock;

test.describe("a run waiting for the device lock is never silent", () => {
  test("the lock helper's regression test passes", () => {
    const r = spawnSync(process.execPath, ["--test", "e2e/helpers/exclusive-lock.test.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("a long wait for a held lock keeps reporting it is still waiting");
    expect(r.stdout).toMatch(/ℹ fail 0/);
  });

  test("a blocked wait's still-waiting lines reach a pipe while it waits, then it takes the freed lock", async () => {
    test.setTimeout(60_000);
    const dir = mkdtempSync(join(tmpdir(), "e2e-device-lock-wait-"));
    // Another run's device lane: a live process holding the lock.
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    try {
      await new Promise((resolve) => holder.once("spawn", resolve));
      const { tryAcquire } = await loadLock();
      expect(tryAcquire("device", { dir, pid: holder.pid!, startOf: () => null })).toBe(true);

      // The waiting run, as run.mjs's device lane waits (blocked, writing with writeSync).
      const waiter = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { acquireSync } from ${JSON.stringify(LOCK)};
import { writeSync } from "node:fs";
const waited = acquireSync("device", {
  dir: ${JSON.stringify(dir)},
  pollMs: 50,
  heartbeatMs: 300,
  timeoutMs: 30000,
  onWait: (o) => writeSync(1, "waiting for the device lock (held by pid " + o?.pid + ")\\n"),
  onStillWaiting: (o, ms) => writeSync(1, "still waiting for the device lock (held by pid " + o?.pid + ", " + ms + " ms)\\n"),
});
writeSync(1, "device lock taken after " + waited + " ms\\n");`,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      waiter.stdout.on("data", (d) => (out += String(d)));
      waiter.stderr.on("data", (d) => (out += String(d)));
      const exited = new Promise<number | null>((resolve) => waiter.once("exit", resolve));

      // While the holder holds it: several still-waiting lines arrive, the waiter still blocked.
      await expect.poll(() => (out.match(/still waiting for the device lock/g) ?? []).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(3);
      expect(out).toContain(`waiting for the device lock (held by pid ${holder.pid})`);
      expect(out).toContain(`still waiting for the device lock (held by pid ${holder.pid},`);
      expect(out).not.toContain("device lock taken");
      expect(waiter.exitCode).toBeNull();

      // The holder ends (its lock is stale): the waiter takes it and goes on.
      holder.kill("SIGKILL");
      expect(await exited, out).toBe(0);
      expect(out).toMatch(/device lock taken after \d+ ms/);
    } finally {
      holder.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("run.mjs's device lane reports while it waits, with a heartbeat within the board's hang limit", async () => {
    const src = readFileSync(join(ROOT, "e2e/run.mjs"), "utf8");
    expect(src).toMatch(/acquireSync\("device",[\s\S]*onStillWaiting:/);
    const { WAIT_HEARTBEAT_MS } = (await import(LOCK)) as { WAIT_HEARTBEAT_MS: number };
    // The board's default silence limit is 10 min; a minute's heartbeat stays far inside it.
    expect(WAIT_HEARTBEAT_MS).toBeLessThanOrEqual(60_000);
  });
});
